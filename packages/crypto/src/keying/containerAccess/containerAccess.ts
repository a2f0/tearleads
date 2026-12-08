import { verifyAccessManifest } from "../access/accessEvent";
import {
  checkpointPathLinks,
  localCheckpointIfItCrosses,
  MAX_CHECKPOINT_PATH_PART,
} from "../access/accessManifestCheckpointPath";
import type { VerifyContainerAccessManifestInput } from "../access/accessManifestVerificationTypes";
import {
  citedText,
  crossingLength,
  encodeIfItFits,
  listArtifactBound,
  required,
} from "../access/accessWire";
import {
  accessManifestCheckpointFromManifest,
  verifyAccessManifestLocalCheckpoint,
} from "../access/checkpoints";
import {
  type ArtifactJson,
  encodeArtifactJson,
  MAX_KEYING_ARTIFACT_JSON_LENGTH,
} from "../core/artifactJson";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { throwCoreRefusal } from "../core/coreRefusal";
import { runVerifier, throwVerification } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import { BODY_BOUND } from "./containerAccessBodies";
import {
  type ContainerAccessManifestEvidence,
  type ContainerMembershipQuestion,
  type ContainerPathEvidenceEntry,
  containerAccessManifestEvidence,
  resolveBodyMemberPrincipalsInCore,
} from "./containerAccessEvidence";
import { STATE_BOUND } from "./containerAccessState";
import type {
  ContainerAccessManifest,
  VerifiedContainerAccessManifest,
} from "./containerAccessTypes";
import { makeVerifiedContainerAccessManifest } from "./containerAccessTypes";
import { manifestFromDerived, stateFromValue } from "./containerAccessWire";
import { answerContainerPathGrants, PATH_BOUND } from "./containerPathCrossing";

export { normalizeContainerAccessEventBody } from "./containerAccessBodies";
export {
  computeContainerAccessKeyTargetHash,
  computeContainerAccessStructuralHash,
  computeContainerDirectGrantRoot,
  deriveContainerAccessManifest,
} from "./containerAccessState";
export {
  principalPolicyMatchesReference,
  resolveContainerPathUserAccessLevel,
  resolveHistoricalContainerPathUserAccessLevel,
} from "./containerPathAccess";

type Input = VerifyContainerAccessManifestInput;

const EVENT_BOUND = listArtifactBound("access event");

/**
 * The most JSON text one verification hands the core: two artifacts at their
 * bound. An event reads the state before it and writes the one after, so two
 * states' worth of text is what a verification needs; the paths and the
 * event cross in what is left.
 */
const MAX_VERIFICATION_JSON_LENGTH = 2 * MAX_KEYING_ARTIFACT_JSON_LENGTH;

/** The verified values of a verification, each as the artifact it crosses as. */
interface EvidenceArtifacts {
  readonly body: ArtifactJson;
  readonly event: ArtifactJson;
  readonly previousManifest: ArtifactJson;
  readonly previousContainerPath: ArtifactJson | undefined;
  readonly parentContainerPath: ArtifactJson | undefined;
  readonly destinationParentContainerPath: ArtifactJson | undefined;
  readonly principalPolicies: ArtifactJson | undefined;
}

interface EncodedEvidence {
  readonly artifacts: EvidenceArtifacts;
  readonly bodyMemberPrincipals: {
    readonly principalType: string;
    readonly principalId: string;
  }[];
}

/** Whether artifacts are together no longer than one verification carries. */
function fitInOneVerification(
  artifacts: readonly (ArtifactJson | undefined)[],
): boolean {
  let length = 0;
  for (const artifact of artifacts) {
    if (artifact) length += crossingLength(artifact);
  }
  return length <= MAX_VERIFICATION_JSON_LENGTH;
}

function refuseTooLong(): never {
  return throwVerification(
    "invalid_shape",
    "container access verification is larger than a keying request carries",
  );
}

type Paths = Pick<
  ContainerAccessManifestEvidence,
  | "destinationParentContainerPath"
  | "parentContainerPath"
  | "previousContainerPath"
>;

/**
 * The evidence as it crosses. The body, the event, and the state before it
 * cross whole or not at all. Paths that do not fit, each or beside the rest,
 * cross as their containers and what the core answers each one's grants
 * allow the event's signer: an ancestor's grants are then no part of this
 * request.
 */
function encodeEvidence(
  input: Input,
  evidence: ContainerAccessManifestEvidence,
): EncodedEvidence {
  const fixed = {
    body: encodeArtifactJson(evidence.body, BODY_BOUND),
    event: encodeArtifactJson(evidence.event, EVENT_BOUND),
    previousManifest: encodeArtifactJson(
      evidence.previousManifest,
      STATE_BOUND,
    ),
  };
  if (!fitInOneVerification(Object.values(fixed))) {
    refuseTooLong();
  }
  const encodePaths = (
    paths: Paths,
    encode: (path: readonly unknown[]) => ArtifactJson | null,
    principalPolicies: ArtifactJson | undefined,
  ) => {
    const encoded = {
      previousContainerPath:
        paths.previousContainerPath && encode(paths.previousContainerPath),
      parentContainerPath:
        paths.parentContainerPath && encode(paths.parentContainerPath),
      destinationParentContainerPath:
        paths.destinationParentContainerPath &&
        encode(paths.destinationParentContainerPath),
    };
    const {
      destinationParentContainerPath,
      parentContainerPath,
      previousContainerPath,
    } = encoded;
    // Null is a path that alone is too long to cross.
    return destinationParentContainerPath !== null &&
      parentContainerPath !== null &&
      previousContainerPath !== null &&
      fitInOneVerification([
        ...Object.values(fixed),
        destinationParentContainerPath,
        parentContainerPath,
        previousContainerPath,
        principalPolicies,
      ])
      ? {
          ...fixed,
          destinationParentContainerPath,
          parentContainerPath,
          previousContainerPath,
          principalPolicies,
        }
      : null;
  };
  const inlinePolicies =
    evidence.principalPolicies === undefined
      ? undefined
      : encodeIfItFits(evidence.principalPolicies);
  if (inlinePolicies !== null) {
    const inline = encodePaths(evidence, encodeIfItFits, inlinePolicies);
    if (inline) {
      return { artifacts: inline, bodyMemberPrincipals: [] };
    }
  }
  const question: ContainerMembershipQuestion = {
    membershipAt: input.authorizationMembership ?? "current",
    principalPolicies: input.principalPolicies ?? [],
    userId: input.event.event.signerUserId,
  };
  const answered = (path: ContainerPathEvidenceEntry[] | undefined) =>
    path && answerContainerPathGrants(path, question);
  const answeredArtifacts = encodePaths(
    {
      previousContainerPath: answered(evidence.previousContainerPath),
      parentContainerPath: answered(evidence.parentContainerPath),
      destinationParentContainerPath: answered(
        evidence.destinationParentContainerPath,
      ),
    },
    (path) => encodeArtifactJson(path, PATH_BOUND),
    undefined,
  );
  if (!answeredArtifacts) {
    refuseTooLong();
  }
  return {
    artifacts: answeredArtifacts,
    bodyMemberPrincipals: resolveBodyMemberPrincipalsInCore(
      evidence.body,
      question,
    ).filter(({ principalId }) => principalId.isWellFormed()),
  };
}

/** What of a verification crosses in its one call, and what is left. */
interface Crossing {
  readonly artifacts: EvidenceArtifacts;
  readonly bodyMemberPrincipals: {
    readonly principalType: string;
    readonly principalId: string;
  }[];
  /** The manifest as received, if it crosses with the rest. */
  readonly received: ArtifactJson | undefined;
  /** Whether a manifest was received that is read after the call. */
  readonly receivedApart: boolean;
  /** The checkpoint path, if it crosses with the rest. */
  readonly checkpoint:
    | {
        readonly localCheckpoint: ArtifactJson;
        readonly predecessors: ReturnType<typeof checkpointPathLinks>;
      }
    | undefined;
}

function planCrossing(
  input: Input,
  evidence: ContainerAccessManifestEvidence,
): Crossing {
  const { checkpointPredecessors, localCheckpoint, manifest } = input;
  const { artifacts, bodyMemberPrincipals } = encodeEvidence(input, evidence);
  const crossing = Object.values(artifacts);
  const encoded = manifest == null ? undefined : encodeIfItFits(manifest);
  const received =
    encoded && fitInOneVerification([...crossing, encoded])
      ? encoded
      : undefined;
  const receivedApart = manifest != null && received === undefined;
  const predecessors = checkpointPathLinks(checkpointPredecessors);
  const local = localCheckpointIfItCrosses(localCheckpoint);
  // The checkpoint crosses only if it too fits beside everything else.
  const checkpointCrosses =
    !receivedApart &&
    local !== null &&
    predecessors.length <= MAX_CHECKPOINT_PATH_PART &&
    fitInOneVerification([...crossing, received, local]);
  return {
    artifacts,
    bodyMemberPrincipals,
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
async function holdToWhatCrossedApart(
  input: Input,
  crossing: Crossing,
  verified: {
    readonly manifest: ContainerAccessManifest;
    readonly manifestHash: string;
  },
): Promise<void> {
  const { checkpointPredecessors, localCheckpoint, manifest } = input;
  // Any manifest that was received and did not cross, whatever value it is.
  if (crossing.receivedApart && manifest != null) {
    // The manifest as received, read in parts and held to the same event,
    // object, predecessor, and checkpoint.
    const result = await verifyAccessManifest({
      manifest,
      expectedManifestHash: input.expectedManifestHash,
      event: input.event,
      expectedObject: {
        objectKind: "container",
        objectId: verified.manifest.objectId,
      },
      expectedPreviousManifestHash: verified.manifest.previousManifestHash,
      localCheckpoint,
      checkpointPredecessors,
    });
    if (!result.ok) throw result.error;
  } else if (!crossing.checkpoint) {
    verifyAccessManifestLocalCheckpoint({
      current: {
        ...accessManifestCheckpointFromManifest(verified),
        previousManifestHash: verified.manifest.previousManifestHash,
      },
      localCheckpoint,
      checkpointPredecessors,
    });
  }
}

/**
 * Verifies the manifest a container access event leaves behind, as
 * `@tearleads/core` decides it in one call: the event's body, the state it
 * leaves its container in, the manifest of that state, its expected hash,
 * and its local checkpoint.
 *
 * Two things cross apart, after that call and where the TypeScript checked
 * them: a manifest as received that is too long to cross beside the rest,
 * which `verifyAccessManifest` then reads in parts, and a checkpoint path
 * too long for one call.
 */
export async function verifyContainerAccessManifest(
  input: Input,
): Promise<KeyingVerificationResult<VerifiedContainerAccessManifest>> {
  return runVerifier(async () => {
    const evidence = containerAccessManifestEvidence(input);
    const crossing = planCrossing(input, evidence);
    const { outcome } = containerKeyingClient.verifyContainerAccessManifest({
      ...crossing.artifacts,
      bodyMemberPrincipals: crossing.bodyMemberPrincipals,
      expectedManifestHash: citedText(input.expectedManifestHash),
      manifest: crossing.received,
      checkpoint: crossing.checkpoint,
    });
    const derived =
      outcome.case === "value"
        ? outcome.value
        : throwCoreRefusal(outcome.value);
    const verified = {
      manifest: manifestFromDerived(derived),
      manifestHash: derived.manifestHash,
    };
    if (verified.manifestHash !== input.expectedManifestHash) {
      throw new Error(
        "@tearleads/core accepted a manifest that does not have its expected hash",
      );
    }
    await holdToWhatCrossedApart(input, crossing, verified);
    return makeVerifiedContainerAccessManifest({
      ...verified,
      event: input.event,
      state: stateFromValue(required(derived.state)),
      checkpoint: accessManifestCheckpointFromManifest(verified),
    });
  });
}
