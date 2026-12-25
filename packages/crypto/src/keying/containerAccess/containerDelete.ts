import type { VerifiedAccessEvent } from "../access/accessEventTypes";
import { encodeIfItFits, listArtifactBound } from "../access/accessWire";
import { type ArtifactJson, encodeArtifactJson } from "../core/artifactJson";
import type { KeyingCanonicalJson } from "../core/canonicalJsonTypes";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { throwCoreRefusal } from "../core/coreRefusal";
import { runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import { principalPolicyDirectoryEvidence } from "../principalPolicy/principalPolicyCrossingLookup";
import type { PrincipalPolicyAuthorization } from "../principalPolicy/principalPolicyTypes";
import {
  containerPathEvidence,
  eventEvidence,
} from "./containerAccessEvidence";
import type { VerifiedContainerAccessManifest } from "./containerAccessTypes";
import { answerContainerPathGrants } from "./containerPathCrossing";

const BODY_BOUND = listArtifactBound("container.delete event body");
const EVIDENCE_BOUND = listArtifactBound("container delete evidence");

/**
 * What a `container.delete` event says it does. The event is terminal: no
 * manifest of the container follows it.
 */
export interface ContainerDeleteAccessEventBody {
  eventType: "container.delete";
  /** The path that authorizes the signer, from the root to the container. */
  authorizingContainerManifestHashes: string[];
}

export interface VerifyContainerDeleteEventInput {
  readonly event: VerifiedAccessEvent;
  /** The verified manifests that the event's body names, root first. */
  readonly authorizingContainerPath: readonly VerifiedContainerAccessManifest[];
  readonly principalPolicies?: readonly PrincipalPolicyAuthorization[];
  readonly expectedContainerId: string;
}

/** What a `container.delete` event says it does, as the core normalizes it. */
export function normalizeContainerDeleteAccessEventBody(
  value: KeyingCanonicalJson,
): ContainerDeleteAccessEventBody {
  const { outcome } = containerKeyingClient.normalizeContainerDeleteBody({
    body: encodeArtifactJson(value, BODY_BOUND),
  });
  if (outcome.case !== "value") return throwCoreRefusal(outcome.value);
  return {
    eventType: "container.delete",
    authorizingContainerManifestHashes: [
      ...outcome.value.authorizingContainerManifestHashes,
    ],
  };
}

/**
 * What `verifyContainerDeleteEvent` hands the core. `answered` replaces each
 * container's grants by what the core answers they allow the signer, which is
 * how a path too long to cross whole does.
 */
export function containerDeleteEvidence(
  input: VerifyContainerDeleteEventInput,
  answered = false,
): Readonly<Record<string, unknown>> {
  const { event, expectedContainerId, principalPolicies = [] } = input;
  const path = containerPathEvidence(input.authorizingContainerPath) ?? [];
  return {
    event: eventEvidence(event),
    authorizingContainerPath: answered
      ? answerContainerPathGrants(path, {
          membershipAt: "referenced",
          principalPolicies,
          userId: event?.event?.signerUserId,
        })
      : path,
    expectedContainerId,
    principalPolicies: answered
      ? undefined
      : principalPolicyDirectoryEvidence(principalPolicies, "referenced"),
  };
}

function encodedEvidence(input: VerifyContainerDeleteEventInput): ArtifactJson {
  return (
    encodeIfItFits(containerDeleteEvidence(input)) ??
    encodeArtifactJson(containerDeleteEvidence(input, true), EVIDENCE_BOUND)
  );
}

/**
 * Holds a verified `container.delete` event to the container the caller expects
 * and to the path that makes its signer an admin of it, with each group read as
 * of the state the path cites. Whether that path is current is the caller's to
 * check, and that the container is empty is the server's.
 */
export async function verifyContainerDeleteEvent(
  input: VerifyContainerDeleteEventInput,
): Promise<KeyingVerificationResult<VerifiedAccessEvent>> {
  return runVerifier(async () => {
    const { outcome } = containerKeyingClient.verifyContainerDeleteEvent({
      body: encodeArtifactJson(input.event?.body, BODY_BOUND),
      evidence: encodedEvidence(input),
    });
    if (outcome.case !== "held" || !outcome.value) {
      return throwCoreRefusal(
        outcome.case === "refusal" ? outcome.value : undefined,
      );
    }
    return input.event;
  });
}
