import { containerKeyingClient } from "../core/containerKeyingClient";
import { digestHex } from "../core/coreKeying";
import { runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import type { BlobContentKeyTarget } from "./containerKekTypes";
import {
  answerList,
  answerOf,
  answerRecord,
  answerText,
} from "./containerKekWire";
import { blobKekTargetEvidence } from "./contentKeyTargetEvidence";
import type {
  DeriveBlobKekTargetsInput,
  VerifiedBlobKekTargets,
} from "./contentKeyTargetTypes";
import { makeVerifiedBlobKekTargets } from "./contentKeyTargetTypes";
import {
  answerTexts,
  blobTargetFromAnswer,
  targetArtifact,
} from "./contentKeyTargetWire";

/*
 * The container keys a blob's content key is wrapped to are derived and
 * hashed by `@tearleads/core` (`keying/container/kek/blob.rs`).
 */

/**
 * The container keys a blob's content key is wrapped to, and the blob's
 * access manifest: for each active binding of the blob to a document, the
 * targets of that document, in the canonical order of their keys.
 *
 * The core decides all of it in one call, from the verified values as
 * contentKeyTargetEvidence.ts writes them. The blob is the caller's, and is
 * returned as it was handed.
 */
export async function deriveBlobKekTargets(
  input: DeriveBlobKekTargetsInput,
): Promise<KeyingVerificationResult<VerifiedBlobKekTargets>> {
  return runVerifier(async () => {
    const { outcome } = containerKeyingClient.deriveContentKeyKekTargets({
      evidence: {
        case: "blob",
        value: targetArtifact(
          blobKekTargetEvidence(input),
          "blob KEK target derivation",
        ),
      },
    });
    const {
      activeBindingIds,
      blobAccessManifestHash,
      blobKeyTargetHash,
      documentManifestHashes,
      linkedContainerKeyEpochIds,
      linkedContainerManifestHashes,
      organizationId,
      targets,
    } = answerRecord(answerOf(outcome));
    return makeVerifiedBlobKekTargets({
      blobId: input.blobId,
      organizationId: answerText(organizationId),
      activeBindingIds: answerTexts(activeBindingIds),
      documentManifestHashes: answerTexts(documentManifestHashes),
      linkedContainerManifestHashes: answerTexts(linkedContainerManifestHashes),
      linkedContainerKeyEpochIds: answerTexts(linkedContainerKeyEpochIds),
      targets: answerList(targets).map(blobTargetFromAnswer),
      blobKeyTargetHash: answerText(blobKeyTargetHash),
      blobAccessManifestHash: answerText(blobAccessManifestHash),
    });
  });
}

/** The hash a blob's content-key targets are named by. */
export async function computeBlobContentKeyTargetHash(
  targets: readonly BlobContentKeyTarget[],
): Promise<string> {
  const { outcome } = containerKeyingClient.containerKekPartHash({
    part: {
      case: "blobContentKeyTargets",
      value: targetArtifact(targets, "blob content-key targets"),
    },
  });
  return digestHex(outcome);
}
