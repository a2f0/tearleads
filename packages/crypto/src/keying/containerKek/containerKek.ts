import { encodeIfItFits } from "../access/accessWire";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { digestHex } from "../core/coreKeying";
import { runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import {
  containerKekStateEvidence,
  resolveContainerKekPolicyMatches,
} from "./containerKekEvidence";
import type {
  ContainerKeyEpoch,
  VerifiedContainerKekState,
  VerifyContainerKekStateInput,
} from "./containerKekTypes";
import { makeVerifiedContainerKekState } from "./containerKekTypes";
import {
  answerList,
  answerOf,
  answerRecord,
  answerText,
  assertRequestCrosses,
  crossKeyEpoch,
  crossWraps,
  kekArtifact,
  keyEpochArtifact,
  keyEpochAsAccepted,
  MAX_PUBLIC_KEY_TEXT_LENGTH,
  requestFits,
  targetFromAnswer,
  wrapsAsAccepted,
} from "./containerKekWire";

/*
 * A container's key state is verified by `@tearleads/core`
 * (`keying/container/kek/`): its key epoch and its wraps are read there, and
 * held to the container's verified manifests, which cross as
 * containerKekEvidence.ts writes them. No key is unwrapped there.
 */

/** The hash a wrap to a child of the container names a key epoch by. */
export async function computeContainerKeyEpochHash(
  keyEpoch: ContainerKeyEpoch,
): Promise<string> {
  const { outcome } = containerKeyingClient.containerKekPartHash({
    part: { case: "keyEpoch", value: keyEpochArtifact(keyEpoch) },
  });
  return digestHex(outcome);
}

/**
 * Verifies that a key epoch and its wraps are the ones a container's
 * verified manifests call for: the epoch is the one the current manifest is
 * at and commits to the key that manifest publishes, it began at the first
 * signed manifest of its id, it is wrapped to the parent epoch its creation
 * cites, and its wraps are exactly those its recipients call for, each
 * justified by the manifest it was made at.
 *
 * The core decides all of it in one call. It answers with the recipient
 * targets it derived, the hashes it took, and the order of the wraps; the
 * key epoch and the wraps returned are the ones it accepted, as they were
 * read to cross.
 */
export async function verifyContainerKekState(
  input: VerifyContainerKekStateInput,
): Promise<KeyingVerificationResult<VerifiedContainerKekState>> {
  return runVerifier(async () => {
    const { containerManifest, userRecipientKeys } = input;
    const epoch = crossKeyEpoch(input.keyEpoch);
    const wraps = crossWraps(input.wraps);
    // The public key is 2 KiB of base64: it crosses as text beside the
    // evidence, which then holds none, unless it is no text a key could be.
    const publicKey: unknown = containerManifest?.state?.containerKeyPublicKey;
    const containerKeyPublicKey =
      typeof publicKey === "string" &&
      publicKey.length <= MAX_PUBLIC_KEY_TEXT_LENGTH &&
      publicKey.isWellFormed()
        ? publicKey
        : undefined;
    const fixed = {
      keyEpoch: epoch.keyEpoch,
      wraps: kekArtifact(wraps.wraps),
      userRecipientKeys: kekArtifact(userRecipientKeys),
    };
    const publicKeyCrossesApart = containerKeyPublicKey !== undefined;
    const inlineEvidence = encodeIfItFits(
      containerKekStateEvidence(input, epoch.read, wraps.wraps, {
        publicKeyCrossesApart,
      }),
    );
    const evidence =
      inlineEvidence &&
      requestFits(
        [...Object.values(fixed), inlineEvidence],
        containerKeyPublicKey?.length,
      )
        ? inlineEvidence
        : (input.principalPolicies?.length ?? 0) > 0
          ? kekArtifact(
              containerKekStateEvidence(input, epoch.read, wraps.wraps, {
                publicKeyCrossesApart,
                resolvedMatches: resolveContainerKekPolicyMatches(
                  [
                    containerManifest,
                    ...(input.containerManifestHistory ?? []),
                  ],
                  input.principalPolicies ?? [],
                ),
              }),
            )
          : kekArtifact(
              containerKekStateEvidence(input, epoch.read, wraps.wraps, {
                publicKeyCrossesApart,
              }),
            );
    const artifacts = { ...fixed, evidence };
    assertRequestCrosses(
      Object.values(artifacts),
      containerKeyPublicKey?.length,
    );
    const { outcome } = containerKeyingClient.verifyContainerKekState({
      ...artifacts,
      containerKeyPublicKey,
    });
    const {
      keyEpochHash,
      keyTargetHash,
      recipientTargets,
      wraps: order,
    } = answerRecord(answerOf(outcome));
    const keyEpoch = keyEpochAsAccepted(epoch);
    return makeVerifiedContainerKekState({
      containerId: containerManifest.state.containerId,
      accessManifestHash: containerManifest.manifestHash,
      containerKeyEpochId: keyEpoch.id,
      containerKeyEpoch: keyEpoch.keyEpoch,
      keyEpoch,
      keyEpochHash: answerText(keyEpochHash),
      parentContainerKeyEpochId: keyEpoch.parentContainerKeyEpochId,
      keyTargetHash: answerText(keyTargetHash),
      recipientTargets: answerList(recipientTargets).map(targetFromAnswer),
      wraps: wrapsAsAccepted(order, wraps),
    });
  });
}
