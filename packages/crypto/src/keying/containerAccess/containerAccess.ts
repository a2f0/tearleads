import {
  holdToWhatCrossedApart,
  planManifestCrossing,
} from "../access/accessManifestCrossing";
import type { VerifyContainerAccessManifestInput } from "../access/accessManifestVerificationTypes";
import {
  citedText,
  encodeIfItFits,
  fitWithin,
  listArtifactBound,
  required,
} from "../access/accessWire";
import { accessManifestCheckpointFromManifest } from "../access/checkpoints";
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
import type { VerifiedContainerAccessManifest } from "./containerAccessTypes";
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
  return fitWithin(MAX_VERIFICATION_JSON_LENGTH, artifacts);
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
    const { artifacts, bodyMemberPrincipals } = encodeEvidence(
      input,
      containerAccessManifestEvidence(input),
    );
    const crossing = planManifestCrossing(
      input,
      Object.values(artifacts),
      fitInOneVerification,
    );
    const { outcome } = containerKeyingClient.verifyContainerAccessManifest({
      ...artifacts,
      bodyMemberPrincipals,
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
