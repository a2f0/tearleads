import { encodeArtifactJson } from "../core/artifactJson";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { throwCoreRefusal } from "../core/coreRefusal";
import { documentKeyingClient } from "../core/documentKeyingClient";
import { runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import type { VerifiedDocumentLinkSetSnapshot } from "../documentAccess/documentAccessTypes";
import { makeVerifiedDocumentLinkSetSnapshot } from "../documentAccess/documentAccessTypes";
import {
  linkSetStateFromJson,
  STATE_BOUND,
} from "../documentAccess/documentAccessWire";
import { readAccessManifest } from "./accessManifest";
import {
  checkpointPathLinks,
  localCheckpointIfItCrosses,
  MAX_CHECKPOINT_PATH_PART,
} from "./accessManifestCheckpointPath";
import type {
  VerifiedAccessManifestCheckpointEvidence,
  VerifiedAccessManifestSnapshot,
} from "./accessManifestSnapshotTypes";
import { makeVerifiedAccessManifestSnapshot } from "./accessManifestSnapshotTypes";
import type {
  AccessManifest,
  AccessManifestCheckpoint,
} from "./accessManifestTypes";
import { type AccessManifestSourceInit, citedText } from "./accessWire";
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

/** Whether the core has been asked about a snapshot's manifest yet. */
interface Asked {
  manifest: boolean;
  /** The canonical JSON of the state the core normalized. */
  state: string;
}

/**
 * Holds a link-set state, the manifest held as its snapshot, the hash both
 * must have, and the local checkpoint, as `@tearleads/core` decides them in
 * one call. A checkpoint path too long for that call is checked after it, in
 * parts, and so is a manifest too long to cross whole; the state is then
 * judged first, as it always was, in a call of its own.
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
    const state = encodeArtifactJson(input.state, STATE_BOUND);
    const expectedManifestHash = citedText(input.expectedManifestHash);
    const predecessors = checkpointPathLinks(input.checkpointPredecessors);
    const local = localCheckpointIfItCrosses(input.localCheckpoint);
    const inOneCall =
      local !== null && predecessors.length <= MAX_CHECKPOINT_PATH_PART;
    const asked: Asked = { manifest: false, state: "" };
    const ask = (source?: AccessManifestSourceInit) => {
      const response = documentKeyingClient.verifyDocumentLinkSetSnapshot({
        state,
        expectedManifestHash,
        source,
        ...(source &&
          inOneCall && {
            checkpoint: { localCheckpoint: local, predecessors },
          }),
      });
      asked.state = response.state;
      return response.outcome;
    };
    const read = await readAccessManifest(input.manifest, (source) => {
      asked.manifest = true;
      const outcome = ask(source);
      if (outcome.case === "stateHeld") {
        throw new Error(
          "@tearleads/core answered for a state when asked for its snapshot",
        );
      }
      return outcome;
    }).catch((error: unknown) => {
      // A manifest read in parts is refused before the core is asked about
      // the snapshot: the state's refusal comes first, as it always did.
      if (!asked.manifest) {
        const outcome = ask();
        if (outcome.case === "refusal" || outcome.case === undefined) {
          throwCoreRefusal(outcome.value);
        }
      }
      throw error;
    });
    const checkpoint = accessManifestCheckpointFromManifest(read);
    if (!inOneCall) {
      verifyAccessManifestLocalCheckpoint({
        checkpointPredecessors: input.checkpointPredecessors,
        current: {
          ...checkpoint,
          previousManifestHash: read.manifest.previousManifestHash,
        },
        localCheckpoint: input.localCheckpoint,
      });
    }
    return makeVerifiedDocumentLinkSetSnapshot({
      ...makeVerifiedAccessManifestSnapshot({ ...read, checkpoint }),
      state: linkSetStateFromJson(asked.state),
    });
  });
}
