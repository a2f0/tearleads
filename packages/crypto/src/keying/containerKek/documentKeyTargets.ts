import { containerKeyingClient } from "../core/containerKeyingClient";
import { digestHex } from "../core/coreKeying";
import { runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import type { DocumentContentKeyTarget } from "./containerKekTypes";
import {
  answerList,
  answerOf,
  answerRecord,
  answerText,
} from "./containerKekWire";
import { documentKekTargetEvidence } from "./contentKeyTargetEvidence";
import type {
  DeriveDocumentKekTargetsInput,
  VerifiedDocumentKekTargets,
} from "./contentKeyTargetTypes";
import { makeVerifiedDocumentKekTargets } from "./contentKeyTargetTypes";
import {
  documentTargetFromAnswer,
  targetArtifact,
} from "./contentKeyTargetWire";

/*
 * The container keys a document's content key is wrapped to are derived and
 * hashed by `@tearleads/core` (`keying/container/kek/targets.rs`).
 */

/** The hash a document content-key bundle's targets are named by. */
export async function computeDocumentContentKeyTargetHash(
  targets: readonly DocumentContentKeyTarget[],
): Promise<string> {
  const { outcome } = containerKeyingClient.containerKekPartHash({
    part: {
      case: "documentContentKeyTargets",
      value: targetArtifact(targets, "document content-key targets"),
    },
  });
  return digestHex(outcome);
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
    const { outcome } = containerKeyingClient.deriveContentKeyKekTargets({
      evidence: {
        case: "document",
        value: targetArtifact(
          documentKekTargetEvidence(input),
          "document KEK target derivation",
        ),
      },
    });
    const { documentKeyTargetHash, targets: derived } = answerRecord(
      answerOf(outcome),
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
