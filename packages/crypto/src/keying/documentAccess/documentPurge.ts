import type { VerifiedAccessEvent } from "../access/accessEventTypes";
import { required } from "../access/accessWire";
import { encodeArtifactJson } from "../core/artifactJson";
import type { KeyingCanonicalJson } from "../core/canonicalJsonTypes";
import { throwCoreRefusal } from "../core/coreRefusal";
import { documentKeyingClient } from "../core/documentKeyingClient";
import { runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import { documentPurgeEvidence } from "./documentAccessEvidence";
import { BODY_BOUND, crossEvidence, purgeBody } from "./documentAccessWire";
import type {
  DocumentPurgeAccessEventBody,
  VerifyDocumentPurgeEventInput,
} from "./documentPurgeTypes";

export type {
  DocumentPurgeAccessEventBody,
  VerifyDocumentPurgeEventInput,
} from "./documentPurgeTypes";

/**
 * What a `document.purge` event says it does, as `@tearleads/core`
 * normalizes it in one call.
 */
export function normalizeDocumentPurgeAccessEventBody(
  value: KeyingCanonicalJson,
): DocumentPurgeAccessEventBody {
  return purgeBody(value);
}

/**
 * Holds a verified `document.purge` event to the document's link set and to
 * the path that makes its signer an admin of the document's one container,
 * as `@tearleads/core` decides it in one call.
 */
export async function verifyDocumentPurgeEvent(
  input: VerifyDocumentPurgeEventInput,
): Promise<KeyingVerificationResult<VerifiedAccessEvent>> {
  return runVerifier(async () => {
    const body = encodeArtifactJson(input.event.body, BODY_BOUND);
    const { outcome } = documentKeyingClient.verifyDocumentPurgeEvent({
      body,
      evidence: required(
        crossEvidence(
          (paths) => [documentPurgeEvidence(input, paths).evidence],
          [body],
        )[0],
      ),
    });
    if (outcome.case !== "held" || !outcome.value) {
      return throwCoreRefusal(
        outcome.case === "refusal" ? outcome.value : undefined,
      );
    }
    return input.event;
  });
}
