import {
  bytesToHex,
  createIdentitySeedPhraseFromEntropy,
  hkdfSha256,
  hmacSha256,
} from "@tearleads/crypto";
import { loadFolderTree } from "./folderTree";
import {
  type SeedSession,
  sleepWithAbort,
  throwIfSeedAborted,
} from "./seedSession";

// Roster and organization membership writes settle as the read model catches up,
// which takes a few round trips.
const SETTLE_ATTEMPTS = 40;
const SETTLE_DELAY_MS = 250;

/**
 * Deterministic HMAC-SHA256 hex id scoped to a signing key, namespace, and key.
 */
export function deriveSeedLocalId(
  signingPrivateKey: Uint8Array,
  namespace: string,
  key: string,
): string {
  return bytesToHex(hmacSha256(signingPrivateKey, `${namespace}/${key}`));
}

/**
 * Deterministic RFC 4122 UUID v4 derived from the signing key, namespace, and
 * key so repeated runs reach the exact same server folder/document IDs without
 * colliding with user-created objects.
 */
export function deriveSeedUuid(
  signingPrivateKey: Uint8Array,
  namespace: string,
  key: string,
): string {
  const bytes = hmacSha256(signingPrivateKey, `${namespace}/${key}`).subarray(
    0,
    16,
  );
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytesToHex(bytes);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

/**
 * Deterministic recovery key derived via HKDF-SHA256 from an owner's signing
 * private key, an explicit domain-separation salt, and a subject identifier.
 */
export function deriveSeedRecoveryKey(
  ownerSigningPrivateKey: Uint8Array,
  salt: string,
  subjectId: string,
): string {
  const entropy = hkdfSha256(ownerSigningPrivateKey, salt, subjectId, 32);
  return createIdentitySeedPhraseFromEntropy(entropy);
}

/** Polls an asynchronous seed convergence step until it succeeds or exhausts attempts. */
export async function settleSeedStep(
  step: () => Promise<boolean>,
  failure: string,
  signal?: AbortSignal | undefined,
): Promise<void> {
  for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt += 1) {
    throwIfSeedAborted(signal);
    if (await step()) return;
    await sleepWithAbort(SETTLE_DELAY_MS, signal);
  }
  throw new Error(failure);
}

export function seedLocalId(
  signingPrivateKey: Uint8Array,
  rootId: string,
  datasetSha256: string,
  key: string,
) {
  return deriveSeedLocalId(
    signingPrivateKey,
    "tearleads.continuity",
    `${rootId}/${datasetSha256}/${key}`,
  );
}

/**
 * The signed-in account's personal root, organization, signing key, and
 * folders. `command` names the command in the refusal when another
 * organization is active.
 */
export async function resolveSeedAccount(
  session: SeedSession,
  organizationId: string | undefined,
  command = "Seed",
) {
  const { sdk } = session;
  if (
    organizationId !== undefined &&
    organizationId !== sdk.session.defaultOrganizationId
  ) {
    throw new Error(
      `${command} requires the signed-in account's personal organization.`,
    );
  }
  const { memberships, nodes } = await loadFolderTree(session);
  const org = memberships.find((m) => m.isPersonalOrganizationOwner);
  if (!org || org.organizationId !== sdk.session.organizationId) {
    throw new Error(
      `${command} requires the signed-in account's personal organization.`,
    );
  }
  const rootId = sdk.runtime.input().auth.rootContainerId;
  const root = nodes.find(
    (node) =>
      node.id === rootId &&
      node.organizationId === org.organizationId &&
      node.parentId === null,
  );
  const keys = sdk.identity.signingKeyPair;
  if (!root || !keys) {
    throw new Error(
      "Could not resolve the account's root and signing identity.",
    );
  }
  return {
    organizationId: org.organizationId,
    rootId: root.id,
    signingPrivateKey: keys.signingPrivateKey,
    folders: nodes.filter((node) => node.organizationId === org.organizationId),
  };
}
