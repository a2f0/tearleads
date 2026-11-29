import {
  assertSealedContainerKekKeyringLength,
  type ContainerKeyEpoch,
  computeContainerKekKeyringHash,
  KeyingVerificationError,
  normalizeContainerAccessEventBody,
  normalizeContainerKekKeyring,
  type VerifiedContainerAccessManifest,
} from "@tearleads/crypto";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import { readKeyingVerificationShape } from "../error";

/**
 * Verifies the served KEK keyring against the signed manifest that minted
 * `keyEpoch`: epoch 1 must carry no keyring, while every rotated epoch (> 1)
 * must carry a well-formed keyring whose canonical hash matches the signed
 * rotation event's `keyringHash`.
 */
export async function verifyContainerKekProjectionKeyring(input: {
  readonly keyEpoch: ContainerKeyEpoch;
  readonly keyring: ContainerWriterProjectionResponse["containerKeks"][number]["keyring"];
  readonly label: string;
  readonly verifiedKekManifestHistory: readonly VerifiedContainerAccessManifest[];
  readonly verifiedManifest: VerifiedContainerAccessManifest;
}): Promise<void> {
  const { keyEpoch, keyring, label } = input;
  const creatingManifest = [
    input.verifiedManifest,
    ...input.verifiedKekManifestHistory,
  ].find(
    (manifest) => manifest.manifestHash === keyEpoch.createdByManifestHash,
  );
  if (!creatingManifest) {
    throw new KeyingVerificationError(
      "missing_dependency",
      `${label} KEK creating manifest is missing`,
    );
  }
  if (keyEpoch.keyEpoch === 1) {
    if (keyring !== null) {
      throw new KeyingVerificationError(
        "object_mismatch",
        `${label} initial KEK epoch must not include a keyring`,
      );
    }
    return;
  }
  const creatingBody = normalizeContainerAccessEventBody(
    creatingManifest.event.body,
  );
  if (
    creatingBody.eventType !== "container.move" &&
    creatingBody.eventType !== "container.rekey" &&
    creatingBody.eventType !== "container.revoke"
  ) {
    throw new KeyingVerificationError(
      "invalid_shape",
      `${label} rotated KEK creating manifest is not a rotation event`,
    );
  }
  if (keyring === null) {
    throw new KeyingVerificationError(
      "object_mismatch",
      `${label} rotated KEK is missing its signed keyring`,
    );
  }
  const parsedKeyring = readKeyingVerificationShape(() =>
    normalizeContainerKekKeyring(keyring),
  );
  if (
    parsedKeyring.containerId !== input.verifiedManifest.state.containerId ||
    parsedKeyring.containerKeyEpochId !== keyEpoch.id
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      `${label} keyring identity does not match container KEK epoch`,
    );
  }
  readKeyingVerificationShape(() =>
    assertSealedContainerKekKeyringLength(parsedKeyring, keyEpoch.keyEpoch),
  );
  const keyringHash = await computeContainerKekKeyringHash(parsedKeyring);
  if (keyringHash !== creatingBody.keyringHash) {
    throw new KeyingVerificationError(
      "hash_mismatch",
      `${label} keyring hash does not match signed creating manifest`,
    );
  }
}

/**
 * Non-throwing predicate for projection verification caching: a damaged or
 * substituted historical keyring must not block unwrapping the current KEK
 * (so log-based keyring repair stays reachable), yet unverified KEK levels
 * must never be persisted for later `k:` citation.
 */
export async function isContainerKekProjectionKeyringVerified(
  input: Parameters<typeof verifyContainerKekProjectionKeyring>[0],
): Promise<boolean> {
  try {
    await verifyContainerKekProjectionKeyring(input);
    return true;
  } catch {
    return false;
  }
}
