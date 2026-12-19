import type { EnginePolicyJournalScope } from "@tearleads/core/engine-wasm";
import { toFingerprint } from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import type { EngineClient } from "../../engine";
import {
  type LiveSyncSigner,
  resolveCanonicalApiOrigin,
  resolveLiveSyncSigner,
  resolveSignerMaterial,
} from "../engineLiveSyncCredentials";

/**
 * Who signs this install's changes to organizations and containers. For an
 * enrolled device it has the public key only: the engine holds the secret one,
 * and compares the enrollment with the device list before it signs.
 */
export interface EngineOrgSigner {
  readonly credentials: LiveSyncSigner;
  /** The enrolled device, or null when the root key signs. */
  readonly deviceId: string | null;
  readonly fingerprint: string;
  readonly publicKeyBase64: string;
}

/** The user's device list no longer names this device, so it signs nothing. */
export class DeviceRemovedError extends Error {
  constructor() {
    super("This device was removed from the account.");
    this.name = "DeviceRemovedError";
  }
}

type SigningCrypto = Parameters<typeof resolveSignerMaterial>[0];

/** The root key as a signer, or null on an install that does not hold it. */
export async function resolveRootOrgSigner(
  crypto: SigningCrypto,
  rootFingerprint: string | null,
): Promise<EngineOrgSigner | null> {
  const material = resolveSignerMaterial(crypto, rootFingerprint);
  if (!material) return null;
  return {
    credentials: { ...material, mode: "explicit" },
    deviceId: null,
    fingerprint: await toFingerprint(material.publicKey),
    publicKeyBase64: bytesToBase64(material.publicKey),
  };
}

/**
 * The enrolled device signs, also on an install that holds the root key. The
 * root key signs only where no device was enrolled. An install whose device was
 * removed, or whose enrollment cannot be read, signs nothing: falling back to
 * the root key there would undo the removal.
 */
export async function resolveEngineOrgSigner(input: {
  readonly apiBaseUrl: string | undefined;
  readonly client: EngineClient;
  readonly crypto: SigningCrypto;
  readonly rootFingerprint: string | null;
  readonly userId: string;
}): Promise<EngineOrgSigner | null> {
  const { apiBaseUrl, client, crypto, rootFingerprint, userId } = input;
  const identityTrustDomain = apiBaseUrl
    ? resolveCanonicalApiOrigin(apiBaseUrl)
    : null;
  if (!identityTrustDomain) return null;
  const response = await client.dispatch({
    identityTrustDomain,
    method: "getDeviceEnrollment",
    userId,
  });
  if (response.kind !== "deviceEnrollment") {
    throw new Error("The device enrollment could not be read.");
  }
  const { enrollment } = response;
  if (enrollment?.status === "removed") {
    throw new DeviceRemovedError();
  }
  if (enrollment?.status !== "enrolled") {
    return resolveRootOrgSigner(crypto, rootFingerprint);
  }
  const credentials = resolveLiveSyncSigner(enrollment, null, null);
  if (!credentials) return null;
  return {
    credentials,
    deviceId: enrollment.deviceId,
    fingerprint: await toFingerprint(
      base64ToBytes(enrollment.signingPublicKey),
    ),
    publicKeyBase64: enrollment.signingPublicKey,
  };
}

/** The enrolled device as a signer whose policies this install accepts. */
export function callerDeviceSignerOf(
  signer: EngineOrgSigner | null,
  userId: string,
) {
  return signer?.deviceId
    ? {
        fingerprint: signer.fingerprint,
        publicKeyBase64: signer.publicKeyBase64,
        userId,
      }
    : null;
}

/** Names the signer of a policy commit, and the device that holds its key. */
export function policyJournalScopeOf(
  signer: Pick<EngineOrgSigner, "deviceId" | "fingerprint">,
  scope: Pick<
    EnginePolicyJournalScope,
    "identityTrustDomain" | "organizationId" | "userId"
  >,
): EnginePolicyJournalScope {
  const { deviceId, fingerprint } = signer;
  return {
    ...scope,
    ...(deviceId ? { deviceSigner: { deviceId, fingerprint } } : {}),
    signingFingerprint: fingerprint,
  };
}
