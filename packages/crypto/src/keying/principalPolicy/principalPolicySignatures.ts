import { verifyHistorySignature } from "../../signing/verifiedHistorySignature";
import { createSignatureHistoryVerifier } from "../../signing/verifiedSignatureHistory";
import type { SignatureDischarge } from "../core/coreKeying";

const verifyHistory = createSignatureHistoryVerifier();

/**
 * Checks the signatures `@tearleads/core` names for a policy chain it has
 * read, through the transcript cache. Every obligation shares one refusal, so
 * a chain whose signatures do not all hold is refused at its first.
 */
export const dischargePrincipalPolicySignatures: SignatureDischarge = async (
  signatures,
) => {
  const valid = await verifyHistory(async function* () {
    yield* signatures;
  });
  return valid ? signatures.length : 0;
};

/** Test fixture for complete loss of volatile signature mathematics caches. */
export function clearPrincipalPolicySignatureCaches(): void {
  verifyHistory.clear();
  verifyHistorySignature.clear();
}
