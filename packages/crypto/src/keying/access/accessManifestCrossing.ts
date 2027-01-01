import type { ArtifactJson } from "../core/artifactJson";
import { verifyAccessManifest } from "./accessEvent";
import {
  checkpointPathLinks,
  localCheckpointIfItCrosses,
  MAX_CHECKPOINT_PATH_PART,
} from "./accessManifestCheckpointPath";
import type { AccessManifest } from "./accessManifestTypes";
import type { VerifyAccessManifestInput } from "./accessManifestVerificationTypes";
import { type AccessManifestLinkInit, encodeIfItFits } from "./accessWire";
import {
  accessManifestCheckpointFromManifest,
  verifyAccessManifestLocalCheckpoint,
} from "./checkpoints";

/*
 * What the container and the document verifiers do with a manifest as
 * received and its local checkpoint. Both cross beside the evidence if they
 * fit in its one call, and are held to the verified manifest after it if not.
 */

type Input = Pick<
  VerifyAccessManifestInput,
  | "checkpointPredecessors"
  | "event"
  | "expectedManifestHash"
  | "localCheckpoint"
> & { readonly manifest?: AccessManifest | undefined };

/** What of a received manifest and its checkpoint crosses in the one call. */
interface ManifestCrossing {
  /** The manifest as received, if it crosses with the rest. */
  readonly received: ArtifactJson | undefined;
  /** Whether a manifest was received that is read after the call. */
  readonly receivedApart: boolean;
  /** The checkpoint path, if it crosses with the rest. */
  readonly checkpoint:
    | {
        readonly localCheckpoint: ArtifactJson;
        readonly predecessors: AccessManifestLinkInit[];
      }
    | undefined;
}

/**
 * Plans what crosses beside `carried`, the evidence of the same call.
 * `fits` says whether artifacts are together no longer than one call carries.
 */
export function planManifestCrossing(
  input: Input,
  carried: readonly (ArtifactJson | undefined)[],
  fits: (artifacts: readonly (ArtifactJson | undefined)[]) => boolean,
): ManifestCrossing {
  const { checkpointPredecessors, localCheckpoint, manifest } = input;
  const encoded = manifest == null ? undefined : encodeIfItFits(manifest);
  const received = encoded && fits([...carried, encoded]) ? encoded : undefined;
  const receivedApart = manifest != null && received === undefined;
  const predecessors = checkpointPathLinks(checkpointPredecessors);
  const local = localCheckpointIfItCrosses(localCheckpoint);
  // The checkpoint crosses only if it too fits beside everything else.
  const checkpointCrosses =
    !receivedApart &&
    local !== null &&
    predecessors.length <= MAX_CHECKPOINT_PATH_PART &&
    fits([...carried, received, local]);
  return {
    received,
    receivedApart,
    checkpoint: checkpointCrosses
      ? { localCheckpoint: local, predecessors }
      : undefined,
  };
}

/**
 * Holds a verified manifest to what did not cross with it, where the
 * TypeScript checked it: last.
 */
export async function holdToWhatCrossedApart(
  input: Input,
  crossing: Pick<ManifestCrossing, "checkpoint" | "receivedApart">,
  verified: {
    readonly manifest: AccessManifest;
    readonly manifestHash: string;
  },
): Promise<void> {
  const { checkpointPredecessors, localCheckpoint, manifest } = input;
  const { objectId, objectKind, previousManifestHash } = verified.manifest;
  // Any manifest that was received and did not cross, whatever value it is.
  if (crossing.receivedApart && manifest != null) {
    // The manifest as received, read in parts and held to the same event,
    // object, predecessor, and checkpoint.
    const result = await verifyAccessManifest({
      manifest,
      expectedManifestHash: input.expectedManifestHash,
      event: input.event,
      expectedObject: { objectKind, objectId },
      expectedPreviousManifestHash: previousManifestHash,
      localCheckpoint,
      checkpointPredecessors,
    });
    if (!result.ok) throw result.error;
  } else if (!crossing.checkpoint) {
    verifyAccessManifestLocalCheckpoint({
      current: {
        ...accessManifestCheckpointFromManifest(verified),
        previousManifestHash,
      },
      localCheckpoint,
      checkpointPredecessors,
    });
  }
}
