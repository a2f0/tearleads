import { normalizeReferencedPrincipalHead } from "../access/accessEvent";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { digestHex } from "../core/coreKeying";
import { ok, toVerificationResult } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import type { ReferencedPrincipalHead } from "../principalPolicy/principalPolicyTypes";
import { containerKekRecipientEvidence } from "./containerKekEvidence";
import type {
  ContainerKekRecipientTarget,
  DeriveContainerKekRecipientTargetsInput,
} from "./containerKekTypes";
import {
  answerList,
  answerOf,
  assertRequestCrosses,
  kekArtifact,
  targetFromAnswer,
} from "./containerKekWire";

/*
 * Who a container's key is wrapped to is derived and hashed by
 * `@tearleads/core` (`keying/container/kek/recipients.rs`).
 */

/**
 * The id of the key epoch a wrap to a principal targets: the principal, its
 * key epoch, and the state a container cites for it. A wrap is made with
 * this id before any verifier reads it, so it is built here, from the head
 * the core normalized; the core derives the same id where it verifies one.
 */
export function derivePrincipalRecipientKeyEpochId(
  reference: ReferencedPrincipalHead,
): string {
  const normalizedReference = normalizeReferencedPrincipalHead(reference);

  return [
    normalizedReference.principalType,
    normalizedReference.principalId,
    normalizedReference.keyEpoch,
    normalizedReference.stateHash,
  ].join(":");
}

/**
 * Who a container's key is wrapped to: each user and group it grants
 * directly, and its parent, in the canonical order of their keys.
 */
export function deriveContainerKekRecipientTargets(
  input: DeriveContainerKekRecipientTargetsInput,
): KeyingVerificationResult<readonly ContainerKekRecipientTarget[]> {
  try {
    const request = {
      userRecipientKeys: kekArtifact(input.userRecipientKeys),
      evidence: kekArtifact(containerKekRecipientEvidence(input)),
    };
    assertRequestCrosses(Object.values(request));
    const { outcome } =
      containerKeyingClient.deriveContainerKekRecipientTargets(request);
    return ok(answerList(answerOf(outcome)).map(targetFromAnswer));
  } catch (error) {
    return toVerificationResult(error);
  }
}

/** The hash a container KEK state commits to as its `keyTargetHash`. */
export async function computeContainerKekRecipientTargetHash(
  targets: readonly ContainerKekRecipientTarget[],
): Promise<string> {
  const { outcome } = containerKeyingClient.containerKekPartHash({
    part: { case: "recipientTargets", value: kekArtifact(targets) },
  });
  return digestHex(outcome);
}
