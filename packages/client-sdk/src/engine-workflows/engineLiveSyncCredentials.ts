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
import {
  type OpenRootIdentityBinding,
  runDirectWithOptionalEngineRootIdentity,
} from "./auth/engineOpenIdentity";
import type { EngineLiveSyncTarget } from "./engineLiveSyncTypes";

/** ML-KEM-1024 secret key layout: dk_pke (1536 bytes) || ek_pke (1568 bytes) || H(ek) || z */
const ML_KEM1024_PK_OFFSET = 1536;

export type SyncInstallCredentialsPayload = Extract<
  EngineClientCommand,
  { readonly method: "syncInstallCredentials" }
>["credentials"];

export interface OpenRootSigner {
  readonly deviceId: string;
  readonly keyTag: string;
  readonly publicKey: Uint8Array;
  readonly rootSigningKeyFingerprint: string;
}

type SigningCrypto = Pick<
  RuntimeSnapshot["crypto"],
  "signingFingerprint" | "signingKeyPair"
>;

export type LiveSyncSigner =
  | ({ readonly mode: "openRoot" } & OpenRootSigner)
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

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function resolveSignerDeviceId(
  crypto: SigningCrypto | null,
  signingFingerprint: string | null,
): string | null {
  const effectiveFp = crypto?.signingFingerprint ?? signingFingerprint;
  if (typeof effectiveFp === "string" && effectiveFp.length > 0) {
    return createDocumentSignerDeviceId(effectiveFp);
  }
  return null;
}

/**
 * Names the open root signing identity for an install that has no enrolled
 * device. Carries only the public key and fingerprint; the secret key stays
 * inside the worker via `openIdentity`.
 */
export function resolveOpenRootSigner(
  crypto: SigningCrypto | null,
  signingFingerprint: string | null,
): OpenRootSigner | null {
  if (!crypto) return null;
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
    rootSigningKeyFingerprint: effectiveFp,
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

/**
 * Splits caller unwrap keys into the open root identity (resolved in the worker
 * via `openIdentity`) and any extra non-root encryption secret keys.
 */
export function resolveLiveSyncCallerKeys(
  crypto: RuntimeSnapshot["crypto"] | null,
  signingFingerprint: string | null,
): {
  readonly extraEncryptionKeys: ReadonlyArray<Uint8Array>;
  readonly openRootSigningFingerprint: string | null;
} {
  if (!crypto) {
    return { extraEncryptionKeys: [], openRootSigningFingerprint: null };
  }
  const effectiveFp = crypto.signingFingerprint ?? signingFingerprint;
  const hasOpenRootKeys = Boolean(
    effectiveFp &&
      crypto.signingKeyPair &&
      crypto.encapsulationKeyPair &&
      crypto.encapsulationKeyPair.secretKey.byteLength ===
        ML_KEM1024_SECRET_KEY_BYTES,
  );
  const allKeys = resolveEncryptionSecretKeys(crypto);
  if (!hasOpenRootKeys || !effectiveFp || !crypto.encapsulationKeyPair) {
    return {
      extraEncryptionKeys: allKeys,
      openRootSigningFingerprint: null,
    };
  }
  const rootEncSecret = crypto.encapsulationKeyPair.secretKey;
  if (!allKeys.some((key) => bytesEqual(key, rootEncSecret))) {
    return {
      extraEncryptionKeys: allKeys,
      openRootSigningFingerprint: null,
    };
  }
  return {
    extraEncryptionKeys: allKeys.filter(
      (key) => !bytesEqual(key, rootEncSecret),
    ),
    openRootSigningFingerprint: effectiveFp,
  };
}

export function authorUsesOpenRootIdentity(
  author: SyncInstallCredentialsPayload["author"],
): boolean {
  return "useOpenRootIdentity" in author && author.useOpenRootIdentity === true;
}

export function credentialsUsesOpenRootIdentity(
  credentials: SyncInstallCredentialsPayload,
): boolean {
  return (
    authorUsesOpenRootIdentity(credentials.author) ||
    credentials.callerKeys?.useOpenRootIdentity === true
  );
}

export function computeCredentialsFingerprint(input: {
  readonly encryptionKeys: ReadonlyArray<Uint8Array>;
  readonly openRootSigningFingerprint?: string | null | undefined;
  readonly organizationId: string;
  readonly signer: OpenRootSigner | LiveSyncSigner | null;
  readonly userId: string;
}): string | null {
  const {
    encryptionKeys,
    openRootSigningFingerprint,
    organizationId,
    signer,
    userId,
  } = input;
  if (!signer) return null;
  const parts = [organizationId, userId, signer.keyTag];
  if (!("mode" in signer) || signer.mode === "openRoot") {
    parts.push(digestBytesForChangeDetection(signer.publicKey));
  }
  if (openRootSigningFingerprint) {
    parts.push(`openRoot:${openRootSigningFingerprint}`);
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

export async function buildSyncCredentialsPayload(input: {
  readonly encryptionKeys?: ReadonlyArray<Uint8Array> | undefined;
  readonly openRootSigningFingerprint?: string | null | undefined;
  readonly organizationId: string;
  readonly signer: OpenRootSigner | LiveSyncSigner;
  readonly userId: string;
}): Promise<SyncInstallCredentialsPayload> {
  const {
    encryptionKeys = [],
    openRootSigningFingerprint = null,
    organizationId,
    signer,
    userId,
  } = input;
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
  const callerKeys = {
    ...(hasUserSecretKeys ? { userSecretKeysByFingerprint } : {}),
    ...(openRootSigningFingerprint
      ? {
          rootSigningKeyFingerprint: openRootSigningFingerprint,
          useOpenRootIdentity: true,
        }
      : {}),
  };

  if ("mode" in signer && signer.mode === "enrolled") {
    return {
      author: {
        organizationId,
        signerDeviceId: signer.deviceId,
        signerUserId: userId,
        useEnrolledDeviceSigner: true,
      },
      callerKeys,
    };
  }

  return {
    author: {
      organizationId,
      rootSigningKeyFingerprint: signer.rootSigningKeyFingerprint,
      signerDeviceId: signer.deviceId,
      signerUserId: userId,
      useOpenRootIdentity: true,
    },
    callerKeys,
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
  readonly transparencyTrustManifestJson?: string | undefined;
  readonly userId: string | null;
}): EngineLiveSyncSessionTarget | null {
  const {
    apiOrigin,
    authToken,
    credentialsFingerprint,
    deviceId,
    enabled,
    engineClient,
    isAuthenticated,
    online,
    organizationId,
    syncEnabled,
    transparencyTrustManifestJson,
    userId,
  } = params;
  if (
    !enabled ||
    !engineClient ||
    !isAuthenticated ||
    !authToken ||
    !userId ||
    !organizationId ||
    !syncEnabled ||
    !apiOrigin ||
    !deviceId
  ) {
    return null;
  }
  return {
    apiOrigin,
    appKind: DOCUMENTS_APP_KIND,
    authToken,
    credentialsFingerprint,
    deviceId,
    online,
    organizationId,
    transparencyTrustManifestJson,
    userId,
  };
}

/**
 * Whether no device was ever enrolled here, so that the root key signs. It does not
 * stand in for a removed device, nor for one that is about to take its place. Only a
 * first enrollment starts without a state of the user's devices, and the engine
 * refuses the root key during any other.
 */
export function mayRootKeySign(
  enrollment: EngineDeviceEnrollmentSummary | null,
): boolean {
  return (
    !enrollment ||
    (enrollment.status === "pending" && enrollment.chainVersion === 0)
  );
}

/**
 * The enrolled device signs where there is one, and the open root identity
 * where none was ever enrolled.
 */
export function resolveLiveSyncSigner(
  enrollment: EngineDeviceEnrollmentSummary | null,
  crypto: SigningCrypto | null,
  signingFingerprint: string | null,
): LiveSyncSigner | null {
  if (enrollment?.status === "enrolled") {
    return {
      deviceId: enrollment.deviceId,
      keyTag: `enrolled:${enrollment.deviceId}:${enrollment.chainVersion}:${enrollment.chainStateHash}:${enrollment.keyEpochCount ?? 0}`,
      mode: "enrolled",
    };
  }
  if (!mayRootKeySign(enrollment)) return null;
  const openRoot = resolveOpenRootSigner(crypto, signingFingerprint);
  return openRoot ? { ...openRoot, mode: "openRoot" } : null;
}

/**
 * Gives the engine the keys that it signs a change of the user with, if it has none yet.
 * Live sync does that itself, but only shortly after it has started, and goes on with
 * these until then. So they have to name the organization that the user is in.
 */
export async function installMissingSyncCredentials(
  client: EngineClient,
  credentials: SyncInstallCredentialsPayload,
  openRoot?: OpenRootIdentityBinding | undefined,
): Promise<void> {
  await runDirectWithOptionalEngineRootIdentity(
    client,
    openRoot,
    credentialsUsesOpenRootIdentity(credentials),
    async () => {
      await client.dispatch({
        credentials: { ...credentials, onlyIfMissing: true },
        method: "syncInstallCredentials",
      });
    },
  );
}
