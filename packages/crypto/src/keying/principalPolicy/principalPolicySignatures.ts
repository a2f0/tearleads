import {
  encodeUnsignedPrincipalState,
  toUnsignedPrincipalState,
} from "../../principalState/principalState";
import { verifyHistorySignature } from "../../signing/verifiedHistorySignature";
import { createSignatureHistoryVerifier } from "../../signing/verifiedSignatureHistory";
import { decodeCanonicalSignature } from "../../signing/verify";
import type { SignatureDischarge } from "../core/coreKeying";
import { throwVerification } from "../core/shared";
import type { NormalizedPrincipalPolicyStateChainEntry } from "./principalPolicyTypes";

const verifyHistory = createSignatureHistoryVerifier();

export async function verifyPrincipalPolicyChainSignatures(input: {
  readonly chain: readonly NormalizedPrincipalPolicyStateChainEntry[];
  readonly signerPublicKeyByUserAndFingerprint: ReadonlyMap<string, Uint8Array>;
}): Promise<void> {
  const valid = await verifyHistory(async function* () {
    for (const { state } of input.chain) {
      const publicKey = input.signerPublicKeyByUserAndFingerprint.get(
        `${state.signerUserId}:${state.signerUserKeyFingerprint}`,
      );
      if (!publicKey)
        throwVerification(
          "missing_dependency",
          "principal policy signer public key is unavailable",
        );
      // Normalized and framed in one crossing into the core.
      const message = encodeUnsignedPrincipalState(
        toUnsignedPrincipalState(state),
      );
      const signature = decodeCanonicalSignature(state.signature);
      if (!signature) {
        throwVerification(
          "signature_mismatch",
          "principal policy state signature verification failed",
        );
      }
      yield {
        signature,
        message,
        publicKey,
      };
    }
  });
  if (!valid)
    throwVerification(
      "signature_mismatch",
      "principal policy state signature verification failed",
    );
}

/**
 * Checks the signatures `@tearleads/core` names for a policy chain it has
 * read, as `verifyPrincipalPolicyChainSignatures` checks a chain's.
 *
 * The core records a state whose signature cannot be checked (its signer's
 * key was not given, or its signature is no signature) as an obligation with
 * no signature. Such a state is refused before any signature's mathematics
 * runs, as it was when every signature was read before any was checked. The
 * others share one refusal, and are checked through the transcript cache.
 */
export const dischargePrincipalPolicySignatures: SignatureDischarge = async (
  signatures,
) => {
  const unchecked = signatures.findIndex(
    ({ signature }) => signature.byteLength === 0,
  );
  if (unchecked >= 0) {
    return unchecked;
  }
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
