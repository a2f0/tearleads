import { expect } from "bun:test";
import type { SignatureObligation } from "@tearleads/core";
import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { sign } from "../../signing/sign";
import type { KeyingVerificationResult } from "./verificationError";
import { expectVerified } from "./verificationError.testFixtures";

type ChangeAnswer = <
  TAnswer extends { readonly obligations: SignatureObligation[] },
>(
  answer: TAnswer,
) => TAnswer;

/** The same message, signed so that it verifies but under a stranger's key. */
function signedByAnother(obligation: SignatureObligation): SignatureObligation {
  const other = generateSigningSeedAndKeyPair();
  return {
    ...obligation,
    signature: sign(obligation.message, other.signingPrivateKey),
    publicKey: other.signingPublicKey,
  };
}

/**
 * Holds `verify`, which accepts, to its signer's signature: it must fail with
 * `message` once the core accepts the artifact on no signature, on another
 * signer's, or on one more than the signer's. `answerWith` makes the core
 * answer as it does, but changed.
 */
export async function expectSignatureRequired(
  verify: () => Promise<KeyingVerificationResult<unknown>>,
  answerWith: (change: ChangeAnswer) => { readonly mockRestore: () => void },
  message: string,
): Promise<void> {
  expectVerified(await verify());
  const faults: ((signers: SignatureObligation) => SignatureObligation[])[] = [
    () => [],
    (signers) => [signedByAnother(signers)],
    (signers) => [signers, signers],
  ];
  for (const fault of faults) {
    const spy = answerWith((answer) => {
      const [signers, ...others] = answer.obligations;
      if (!signers || others.length > 0) {
        throw new Error("expected the signer's signature alone");
      }
      return { ...answer, obligations: fault(signers) };
    });
    try {
      const result = await verify();
      expect(result.ok ? "accepted" : result.error.message).toBe(message);
    } finally {
      spy.mockRestore();
    }
  }
}
