import { containerKeyingClient } from "../core/containerKeyingClient";
import { runVerifier, throwVerification } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import type { VerifiedDocumentLinkSetSnapshot } from "../documentAccess/documentAccessTypes";
import { makeVerifiedDocumentLinkSetSnapshot } from "../documentAccess/documentAccessTypes";
import {
  deriveDocumentLinkSetManifest,
  normalizeDocumentLinkSetManifestState,
} from "../documentAccess/documentLinkSetManifest";
import {
  computeAccessManifestHash,
  readAccessManifest,
} from "./accessManifest";
import type {
  VerifiedAccessManifestCheckpointEvidence,
  VerifiedAccessManifestSnapshot,
} from "./accessManifestSnapshotTypes";
import { makeVerifiedAccessManifestSnapshot } from "./accessManifestSnapshotTypes";
import type {
  AccessManifest,
  AccessManifestCheckpoint,
} from "./accessManifestTypes";
import { citedText } from "./accessWire";
import {
  accessManifestCheckpointFromManifest,
  verifyAccessManifestLocalCheckpoint,
} from "./checkpoints";

export type {
  VerifiedAccessManifestCheckpointEvidence,
  VerifiedAccessManifestSnapshot,
} from "./accessManifestSnapshotTypes";

/**
 * Holds a manifest to the hash its caller expects, as `@tearleads/core`
 * decides it in one call.
 */
export async function verifyAccessManifestSnapshot(input: {
  readonly expectedManifestHash: string;
  readonly manifest: AccessManifest;
}): Promise<KeyingVerificationResult<VerifiedAccessManifestSnapshot>> {
  return runVerifier(async () => {
    const read = await readAccessManifest(
      input.manifest,
      (source) =>
        containerKeyingClient.readAccessManifest({
          source,
          expectedManifestHash: citedText(input.expectedManifestHash),
        }).outcome,
    );
    return makeVerifiedAccessManifestSnapshot({
      ...read,
      checkpoint: accessManifestCheckpointFromManifest(read),
    });
  });
}

/*
 * `verifyDocumentLinkSetSnapshot` stays in TypeScript until document access
 * moves into `@tearleads/core`: it derives a link set's manifest from its
 * state, which is `keying/documentAccess`. Every rule it applies to the
 * manifest itself is the core's, through the functions above.
 */
export async function verifyDocumentLinkSetSnapshot(input: {
  readonly checkpointPredecessors?:
    | readonly VerifiedAccessManifestCheckpointEvidence[]
    | undefined;
  readonly expectedManifestHash: string;
  readonly localCheckpoint?: AccessManifestCheckpoint | null | undefined;
  readonly manifest: AccessManifest;
  readonly state: unknown;
}): Promise<KeyingVerificationResult<VerifiedDocumentLinkSetSnapshot>> {
  return runVerifier(async () => {
    const state = normalizeDocumentLinkSetManifestState(input.state);
    const derivedManifest = await deriveDocumentLinkSetManifest(state);
    const derivedManifestHash =
      await computeAccessManifestHash(derivedManifest);
    if (derivedManifestHash !== input.expectedManifestHash) {
      throwVerification(
        "hash_mismatch",
        "document link-set snapshot hash does not match derived state",
      );
    }
    const verifiedManifest = await verifyAccessManifestSnapshot({
      expectedManifestHash: input.expectedManifestHash,
      manifest: input.manifest,
    });
    if (!verifiedManifest.ok) {
      throw verifiedManifest.error;
    }
    verifyAccessManifestLocalCheckpoint({
      checkpointPredecessors: input.checkpointPredecessors,
      current: {
        ...verifiedManifest.value.checkpoint,
        previousManifestHash:
          verifiedManifest.value.manifest.previousManifestHash,
      },
      localCheckpoint: input.localCheckpoint,
    });
    return makeVerifiedDocumentLinkSetSnapshot({
      ...verifiedManifest.value,
      state,
    });
  });
}
