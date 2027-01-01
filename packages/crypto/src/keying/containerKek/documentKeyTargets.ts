import { runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import type { DocumentContentKeyTarget } from "./containerKekTypes";
import { answerList, answerText } from "./containerKekWire";
import { documentKekTargetEvidence } from "./contentKeyTargetEvidence";
import type {
  DeriveDocumentKekTargetsInput,
  VerifiedDocumentKekTargets,
} from "./contentKeyTargetTypes";
import { makeVerifiedDocumentKekTargets } from "./contentKeyTargetTypes";
import {
  contentKeyTargetHash,
  deriveContentKeyTargets,
  documentTargetFromAnswer,
} from "./contentKeyTargetWire";

/*
 * The container keys a document's content key is wrapped to are derived and
 * hashed by `@tearleads/core` (`keying/container/kek/targets.rs`).
 */

/** The hash a document content-key bundle's targets are named by. */
export async function computeDocumentContentKeyTargetHash(
  targets: readonly DocumentContentKeyTarget[],
): Promise<string> {
  return contentKeyTargetHash("document", targets);
}

/**
 * The container keys a document's content key is wrapped to: one for each
 * container the document is linked to, at the key epoch that container's
 * verified key state is at, in the canonical order of their keys.
 *
 * The core decides all of it in one call, from the verified values as
 * contentKeyTargetEvidence.ts writes them. The document and its manifest
 * hash are the caller's, and are returned as they were handed.
 */
export async function deriveDocumentKekTargets(
  input: DeriveDocumentKekTargetsInput,
): Promise<KeyingVerificationResult<VerifiedDocumentKekTargets>> {
  return runVerifier(async () => {
    const { documentKeyTargetHash, targets: derived } = deriveContentKeyTargets(
      "document",
      documentKekTargetEvidence(input),
    );
    const targets = answerList(derived).map(documentTargetFromAnswer);
    return makeVerifiedDocumentKekTargets({
      documentId: input.documentManifest.state.documentId,
      linkSetManifestHash: input.documentManifest.manifestHash,
      linkedContainerManifestHashes: targets.map(
        (target) => target.containerManifestHash,
      ),
      linkedContainerKeyEpochIds: targets.map(
        (target) => target.containerKeyEpochId,
      ),
      targets,
      documentKeyTargetHash: answerText(documentKeyTargetHash),
    });
  });
}
