import { type ArtifactJson, encodeArtifactJson } from "../core/artifactJson";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { recordArtifactBound } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { KeyingVerificationError } from "../core/verificationError";
import type { VerifiedAccessManifestCheckpointEvidence } from "./accessManifestSnapshotTypes";
import type { AccessManifestCheckpoint } from "./accessManifestTypes";
import {
  type AccessManifestLinkInit,
  checkpointToCross,
  citedNumber,
  citedText,
} from "./accessWire";

/*
 * How a manifest, its local checkpoint, and the verified manifests between
 * them cross into `@tearleads/core`, which decides whether the path holds.
 */

type CheckpointPathInit = NonNullable<
  NonNullable<
    Parameters<
      (typeof containerKeyingClient)["checkAccessManifestLocalCheckpoint"]
    >[0]
  >["checkpoint"]
>;

const MANIFEST_CHECKPOINT_BOUND = recordArtifactBound(
  "access manifest checkpoint",
);

/**
 * The most verified manifests of a checkpoint path one request carries. A
 * longer path crosses in parts, and the core resumes each where the part
 * before it ended.
 */
export const MAX_CHECKPOINT_PATH_PART = 2048;

type CheckpointLink = Partial<AccessManifestCheckpoint> & {
  readonly previousManifestHash?: string | null;
};

/** A manifest of a checkpoint path as the core compares its fields. */
export function linkOf(
  link: CheckpointLink | undefined,
): AccessManifestLinkInit {
  return {
    objectKind: citedText(link?.objectKind),
    objectId: citedText(link?.objectId),
    organizationId: citedText(link?.organizationId),
    epoch: citedNumber(link?.epoch),
    manifestHash: citedText(link?.manifestHash),
    previousManifestHash: citedText(link?.previousManifestHash),
  };
}

/**
 * The verified manifests of a path as they cross: each one's checkpoint and
 * the manifest it follows.
 */
export function checkpointPathLinks(
  predecessors: readonly VerifiedAccessManifestCheckpointEvidence[] | undefined,
): AccessManifestLinkInit[] {
  return (predecessors ?? []).map((evidence) =>
    linkOf({
      ...evidence?.checkpoint,
      previousManifestHash: evidence?.manifest?.previousManifestHash,
    }),
  );
}

/** The local checkpoint as it crosses, whatever value the caller holds. */
function encodeLocalCheckpoint(localCheckpoint: unknown): ArtifactJson {
  return encodeArtifactJson(
    checkpointToCross(localCheckpoint),
    MANIFEST_CHECKPOINT_BOUND,
  );
}

/**
 * The local checkpoint as it crosses, or null for one too long to: its
 * caller then leaves it to `verifyAccessManifestLocalCheckpoint`, which
 * refuses it.
 */
export function localCheckpointIfItCrosses(
  localCheckpoint: unknown,
): ArtifactJson | null {
  try {
    return encodeLocalCheckpoint(localCheckpoint);
  } catch (error) {
    if (error instanceof KeyingVerificationError) return null;
    throw error;
  }
}

/**
 * Holds `current` to the local checkpoint through `links`, as
 * `@tearleads/core` decides it. A path of at most
 * `MAX_CHECKPOINT_PATH_PART` manifests is one call; a longer one crosses in
 * parts, each resumed where the core says the last one ended.
 */
export function checkLocalCheckpoint(
  current: AccessManifestLinkInit,
  localCheckpoint: unknown,
  links: readonly AccessManifestLinkInit[],
): void {
  const artifact = encodeLocalCheckpoint(localCheckpoint);
  let resume: CheckpointPathInit["resume"];
  for (let start = 0; ; start += MAX_CHECKPOINT_PATH_PART) {
    const more = start + MAX_CHECKPOINT_PATH_PART < links.length;
    const { outcome } =
      containerKeyingClient.checkAccessManifestLocalCheckpoint({
        current,
        checkpoint: {
          localCheckpoint: artifact,
          predecessors: links.slice(start, start + MAX_CHECKPOINT_PATH_PART),
          resume,
          more,
        },
      });
    if (outcome.case === "refusal" || outcome.case === undefined) {
      throwCoreRefusal(outcome.value);
    }
    // A part with more to follow is answered with where the next resumes,
    // or, for the first part only, as held: there is no checkpoint, or the
    // manifest is the checkpoint's. The last part is answered as held.
    // Any other answer is a fault, and never an acceptance.
    if (outcome.case === "resume" && more) {
      resume = outcome.value;
      continue;
    }
    if (outcome.case === "value" && (!more || resume === undefined)) {
      return;
    }
    throw new Error(
      "@tearleads/core did not say where a checkpoint path resumes",
    );
  }
}
