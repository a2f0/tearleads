import type { EngineDeviceEnrollmentSummary } from "@tearleads/core/engine-wasm";
import {
  ML_DSA87_PUBLIC_KEY_BYTES,
  ML_DSA87_SECRET_KEY_BYTES,
  ML_KEM1024_PUBLIC_KEY_BYTES,
  ML_KEM1024_SECRET_KEY_BYTES,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocumentSignerDeviceId,
  DOCUMENTS_APP_KIND,
} from "../data/documents/documentConstants";
import type { EngineClient, EngineClientCommand } from "../engine";
import type { WorkflowRuntimeInput as RuntimeSnapshot } from "../workflows/shared/shellRuntimeTypes";
import type { EngineLiveSyncTarget } from "./engineLiveSyncMachine";

/** ML-KEM-1024 secret key layout: dk_pke (1536 bytes) || ek_pke (1568 bytes) || H(ek) || z */
const ML_KEM1024_PK_OFFSET = 1536;

export type SyncInstallCredentialsPayload = Extract<
  EngineClientCommand,
  { readonly method: "syncInstallCredentials" }
>["credentials"];

export interface SignerMaterial {
  readonly deviceId: string;
  readonly keyTag: string;
  readonly publicKey: Uint8Array;
  readonly secretKey: Uint8Array;
}

export type LiveSyncSigner =
  | ({ readonly mode: "explicit" } & SignerMaterial)
  | {
      readonly deviceId: string;
      readonly keyTag: string;
      readonly mode: "enrolled";
    };

/**
 * Resolves `apiBaseUrl` (absolute or origin-relative) to the canonical
 * `scheme://host[:port]` origin expected by Rust engine sync and backups.
 */
export function resolveCanonicalApiOrigin(apiBaseUrl: string): string | null {
  const trimmed = apiBaseUrl.trim();
  if (trimmed.length === 0) return null;
  try {
    const base =
      typeof globalThis.location?.href === "string"
        ? globalThis.location.href
        : "http://localhost";
    const parsed = new URL(trimmed, base);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function digestBytesForChangeDetection(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const b = bytes[i] ?? 0;
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((b + i) & 0xff), 0x01000193) >>> 0;
  }
  return `${bytes.byteLength}:${h1.toString(16)}:${h2.toString(16)}`;
}

export function resolveSignerDeviceId(
  crypto: RuntimeSnapshot["crypto"] | null,
  signingFingerprint: string | null,
): string | null {
  const artifactDevice = crypto?.artifactSigner?.deviceName;
  if (typeof artifactDevice === "string" && artifactDevice.length > 0) {
    return artifactDevice;
  }
  const effectiveFp = crypto?.signingFingerprint ?? signingFingerprint;
  if (typeof effectiveFp === "string" && effectiveFp.length > 0) {
    return createDocumentSignerDeviceId(effectiveFp);
  }
  return null;
}

export function resolveSignerMaterial(
  crypto: RuntimeSnapshot["crypto"] | null,
  signingFingerprint: string | null,
): SignerMaterial | null {
  if (!crypto) return null;
  const artifactSigner = crypto.artifactSigner;
  if (artifactSigner) {
    if (
      artifactSigner.deviceName.length === 0 ||
      artifactSigner.publicKey?.byteLength !== ML_DSA87_PUBLIC_KEY_BYTES ||
      artifactSigner.privateKey.byteLength !== ML_DSA87_SECRET_KEY_BYTES
    ) {
      return null;
    }
    return {
      deviceId: artifactSigner.deviceName,
      keyTag: `device:${artifactSigner.deviceName}:${artifactSigner.fingerprint}`,
      publicKey: artifactSigner.publicKey,
      secretKey: artifactSigner.privateKey,
    };
  }
  const effectiveFp = crypto.signingFingerprint ?? signingFingerprint;
  const signingKeyPair = crypto.signingKeyPair;
  if (
    !effectiveFp ||
    !signingKeyPair ||
    signingKeyPair.signingPublicKey.byteLength !== ML_DSA87_PUBLIC_KEY_BYTES ||
    signingKeyPair.signingPrivateKey.byteLength !== ML_DSA87_SECRET_KEY_BYTES
  ) {
    return null;
  }
  return {
    deviceId: createDocumentSignerDeviceId(effectiveFp),
    keyTag: `root:${effectiveFp}`,
    publicKey: signingKeyPair.signingPublicKey,
    secretKey: signingKeyPair.signingPrivateKey,
  };
}

export function resolveEncryptionSecretKeys(
  crypto: RuntimeSnapshot["crypto"] | null,
): ReadonlyArray<Uint8Array> {
  if (!crypto) return [];
  const raw =
    crypto.userEncryptionSecretKeys !== undefined
      ? crypto.userEncryptionSecretKeys
      : crypto.encapsulationKeyPair
        ? [crypto.encapsulationKeyPair.secretKey]
        : [];
  return raw.filter((key) => key.byteLength === ML_KEM1024_SECRET_KEY_BYTES);
}

export function computeCredentialsFingerprint(input: {
  readonly encryptionKeys: ReadonlyArray<Uint8Array>;
  readonly organizationId: string;
  readonly signer: SignerMaterial | LiveSyncSigner | null;
  readonly userId: string;
}): string | null {
  const { encryptionKeys, organizationId, signer, userId } = input;
  if (!signer) return null;
  const parts = [organizationId, userId, signer.keyTag];
  if (!("mode" in signer) || signer.mode === "explicit") {
    parts.push(digestBytesForChangeDetection(signer.publicKey));
  }
  for (const key of encryptionKeys) {
    const pkView = key.subarray(
      ML_KEM1024_PK_OFFSET,
      ML_KEM1024_PK_OFFSET + ML_KEM1024_PUBLIC_KEY_BYTES,
    );
    parts.push(digestBytesForChangeDetection(pkView));
  }
  return parts.join("|");
}

export type ExplicitSyncInstallCredentialsPayload = Omit<
  SyncInstallCredentialsPayload,
  "author"
> & {
  readonly author: Extract<
    SyncInstallCredentialsPayload["author"],
    { readonly signerPublicKeyBase64: string }
  >;
};

export async function buildSyncCredentialsPayload(input: {
  readonly encryptionKeys: ReadonlyArray<Uint8Array>;
  readonly organizationId: string;
  readonly signer: SignerMaterial;
  readonly userId: string;
}): Promise<ExplicitSyncInstallCredentialsPayload>;
export async function buildSyncCredentialsPayload(input: {
  readonly encryptionKeys: ReadonlyArray<Uint8Array>;
  readonly organizationId: string;
  readonly signer: SignerMaterial | LiveSyncSigner;
  readonly userId: string;
}): Promise<SyncInstallCredentialsPayload>;
export async function buildSyncCredentialsPayload(input: {
  readonly encryptionKeys: ReadonlyArray<Uint8Array>;
  readonly organizationId: string;
  readonly signer: SignerMaterial | LiveSyncSigner;
  readonly userId: string;
}): Promise<SyncInstallCredentialsPayload> {
  const { encryptionKeys, organizationId, signer, userId } = input;
  const userSecretKeysByFingerprint: Record<string, string> = {};
  for (const secretKey of encryptionKeys) {
    const skCopy = secretKey.slice();
    const pkCopy = skCopy.slice(
      ML_KEM1024_PK_OFFSET,
      ML_KEM1024_PK_OFFSET + ML_KEM1024_PUBLIC_KEY_BYTES,
    );
    try {
      const fingerprint = await toFingerprint(pkCopy);
      userSecretKeysByFingerprint[fingerprint] = bytesToBase64(skCopy);
    } finally {
      skCopy.fill(0);
      pkCopy.fill(0);
    }
  }

  const hasUserSecretKeys = Object.keys(userSecretKeysByFingerprint).length > 0;
  if ("mode" in signer && signer.mode === "enrolled") {
    return {
      author: {
        organizationId,
        signerDeviceId: signer.deviceId,
        signerUserId: userId,
        useEnrolledDeviceSigner: true,
      },
      callerKeys: hasUserSecretKeys ? { userSecretKeysByFingerprint } : {},
    };
  }

  const signerPublicCopy = signer.publicKey.slice();
  const signerSecretCopy = signer.secretKey.slice();
  let signerPublicKeyBase64: string;
  let signerSecretKeyBase64: string;
  try {
    signerPublicKeyBase64 = bytesToBase64(signerPublicCopy);
    signerSecretKeyBase64 = bytesToBase64(signerSecretCopy);
  } finally {
    signerPublicCopy.fill(0);
    signerSecretCopy.fill(0);
  }

  return {
    author: {
      organizationId,
      signerDeviceId: signer.deviceId,
      signerPublicKeyBase64,
      signerSecretKeyBase64,
      signerUserId: userId,
    },
    callerKeys: hasUserSecretKeys ? { userSecretKeysByFingerprint } : {},
  };
}

/** The session to sync, before the host's suspension is applied to it. */
export type EngineLiveSyncSessionTarget = Omit<
  EngineLiveSyncTarget,
  "suspended"
>;

export function buildLiveSyncTarget(params: {
  readonly apiOrigin: string | null;
  readonly authToken: string | null;
  readonly credentialsFingerprint: string | null;
  readonly deviceId: string | null;
  readonly enabled: boolean;
  readonly engineClient: EngineClient | null;
  readonly isAuthenticated: boolean;
  readonly online: boolean;
  readonly organizationId: string | null;
  readonly syncEnabled: boolean;
  readonly userId: string | null;
}): EngineLiveSyncSessionTarget | null {
  if (
    !params.enabled ||
    !params.engineClient ||
    !params.isAuthenticated ||
    !params.authToken ||
    !params.userId ||
    !params.organizationId ||
    !params.syncEnabled ||
    !params.apiOrigin ||
    !params.deviceId
  ) {
    return null;
  }
  return {
    apiOrigin: params.apiOrigin,
    appKind: DOCUMENTS_APP_KIND,
    authToken: params.authToken,
    credentialsFingerprint: params.credentialsFingerprint,
    deviceId: params.deviceId,
    online: params.online,
    organizationId: params.organizationId,
    userId: params.userId,
  };
}

export function resolveLiveSyncSigner(
  enrolledDevice: EngineDeviceEnrollmentSummary | null,
  crypto: RuntimeSnapshot["crypto"] | null,
  signingFingerprint: string | null,
): LiveSyncSigner | null {
  if (enrolledDevice) {
    return {
      deviceId: enrolledDevice.deviceId,
      keyTag: `enrolled:${enrolledDevice.deviceId}:${enrolledDevice.chainVersion}:${enrolledDevice.chainStateHash}:${enrolledDevice.keyEpochCount ?? 0}`,
      mode: "enrolled",
    };
  }
  const explicit = resolveSignerMaterial(crypto, signingFingerprint);
  return explicit ? { ...explicit, mode: "explicit" } : null;
}
