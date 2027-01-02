import {
  checkLocalCheckpoint,
  checkpointPathLinks,
  linkOf,
} from "./accessManifestCheckpointPath";
import type { VerifiedAccessManifestCheckpointEvidence } from "./accessManifestSnapshotTypes";
import type {
  AccessManifest,
  AccessManifestCheckpoint,
} from "./accessManifestTypes";

export type { VerifiedAccessManifestCheckpointEvidence } from "./accessManifestSnapshotTypes";

export function accessManifestCheckpointFromManifest(input: {
  readonly manifest: AccessManifest;
  readonly manifestHash: string;
}): AccessManifestCheckpoint {
  return {
    objectKind: input.manifest.objectKind,
    objectId: input.manifest.objectId,
    organizationId: input.manifest.organizationId,
    epoch: input.manifest.epoch,
    manifestHash: input.manifestHash,
  };
}

/**
 * Holds a manifest to the last one of its object this device accepted.
 * Throws the refusal; a manifest that is held answers nothing.
 */
export function verifyAccessManifestLocalCheckpoint(input: {
  readonly current: AccessManifestCheckpoint & {
    readonly previousManifestHash: string | null;
  };
  readonly localCheckpoint: AccessManifestCheckpoint | null | undefined;
  readonly checkpointPredecessors:
    | readonly VerifiedAccessManifestCheckpointEvidence[]
    | undefined;
}): void {
  checkLocalCheckpoint(
    linkOf(input.current),
    input.localCheckpoint,
    checkpointPathLinks(input.checkpointPredecessors),
  );
}
