import { encodeArtifactJson } from "../core/artifactJson";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { recordArtifactBound } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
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
import {
  checkpointToCross,
  encodeIfItFits,
  listArtifactBound,
} from "./accessWire";
import type {
  IdentityStateHead,
  VerifiedIdentityState,
  VerifyIdentityStateCheckpointInput,
} from "./checkpointTypes";
import { makeVerifiedIdentityState } from "./checkpointTypes";

export type { VerifiedAccessManifestCheckpointEvidence } from "./accessManifestSnapshotTypes";

type IdentityStateHeadValue = Extract<
  ReturnType<
    (typeof containerKeyingClient)["normalizeIdentityStateHead"]
  >["outcome"],
  { case: "value" }
>["value"];

const HEAD_BOUND = recordArtifactBound("identity state head");
const IDENTITY_CHECKPOINT_BOUND = recordArtifactBound(
  "identity state checkpoint",
);
const PREDECESSORS_BOUND = listArtifactBound(
  "identity state checkpoint predecessors",
);

function identityStateHeadFromValue(
  value: IdentityStateHeadValue,
): IdentityStateHead {
  return {
    identityId: value.identityId,
    version: value.version,
    stateHash: value.stateHash,
    previousStateHash: value.previousStateHash ?? null,
  };
}

/** The head `value` holds, as `@tearleads/core` normalizes one. */
export function normalizeIdentityStateHead(value: unknown): IdentityStateHead {
  const { outcome } = containerKeyingClient.normalizeIdentityStateHead({
    head: encodeArtifactJson(value, HEAD_BOUND),
  });
  return outcome.case === "value"
    ? identityStateHeadFromValue(outcome.value)
    : throwCoreRefusal(outcome.value);
}

/**
 * Holds an identity's head to the local checkpoint, in one call into
 * `@tearleads/core`.
 */
export async function verifyIdentityStateCheckpoint({
  checkpointPredecessors,
  head,
  localCheckpoint,
}: VerifyIdentityStateCheckpointInput): Promise<
  KeyingVerificationResult<VerifiedIdentityState>
> {
  return runVerifier(async () => {
    // Predecessors too long to cross are left out, and the core answers
    // what the head and its checkpoint decide without them. Only a head
    // that needs them is then refused for their length, where the
    // TypeScript read them: after everything else.
    const predecessors = encodeIfItFits(checkpointPredecessors);
    const { chainPending, outcome } =
      containerKeyingClient.verifyIdentityStateCheckpoint({
        head: encodeArtifactJson(head, HEAD_BOUND),
        localCheckpoint: encodeArtifactJson(
          checkpointToCross(localCheckpoint),
          IDENTITY_CHECKPOINT_BOUND,
        ),
        ...(predecessors && { checkpointPredecessors: predecessors }),
      });
    if (outcome.case !== "value") {
      return throwCoreRefusal(outcome.value);
    }
    if (chainPending) {
      if (predecessors) {
        throw new Error(
          "@tearleads/core left an identity state chain it was given unread",
        );
      }
      return PREDECESSORS_BOUND.refuseOversize();
    }
    const normalizedHead = identityStateHeadFromValue(outcome.value);
    const { identityId, version, stateHash } = normalizedHead;
    return makeVerifiedIdentityState({
      identityId,
      version,
      stateHash,
      head: normalizedHead,
      checkpoint: { identityId, version, stateHash },
    });
  });
}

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
