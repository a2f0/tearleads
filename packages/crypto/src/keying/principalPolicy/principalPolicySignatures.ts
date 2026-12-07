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

const SIGNER_KEY_FINGERPRINT = /^[0-9a-f]{64}$/;

const verifyHistory = createSignatureHistoryVerifier();

export async function verifyPrincipalPolicyChainSignatures(input: {
  readonly chain: readonly NormalizedPrincipalPolicyStateChainEntry[];
  readonly signerPublicKeyByUserAndFingerprint: ReadonlyMap<string, Uint8Array>;
}): Promise<void> {
  const valid = await verifyHistory(async function* () {
    for (const { state } of input.chain) {
      // A signer's key is held under its user, a colon, and its fingerprint,
      // which is 64 hex digits. Only a fingerprint of that form is looked
      // up: any other could spell another user's key across the colon.
      const publicKey = SIGNER_KEY_FINGERPRINT.test(
        state.signerUserKeyFingerprint,
      )
        ? input.signerPublicKeyByUserAndFingerprint.get(
            `${state.signerUserId}:${state.signerUserKeyFingerprint}`,
          )
        : undefined;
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
 * read, through the transcript cache `verifyPrincipalPolicyChainSignatures`
 * checks a chain's through. They share one refusal, so a chain whose
 * signatures do not all hold is refused at its first.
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
