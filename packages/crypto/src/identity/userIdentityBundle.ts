import { KeyingVerificationError } from "../keying/core/verificationError";
import { identityClient } from "./identityClient";

// A lone surrogate has no UTF-8 form, so the commitment refuses it the way
// canonical keying JSON does, rather than commit to a replacement character.
function requireWellFormed(label: string, value: string): void {
  if (!value.isWellFormed()) {
    throw new KeyingVerificationError(
      "invalid_shape",
      `User identity bundle ${label} must be well-formed Unicode`,
    );
  }
}

/**
 * The identity-link v1 commitment shared by links and signed policy members:
 * SHA-256 over the compact JSON tuple of the trust domain, the user, and each
 * algorithm name with its base64 public key, which the core frames and hashes.
 * Callers supply a validated user identity and its canonical deployment trust
 * domain; this function never substitutes a request origin or another domain.
 */
export async function computeUserIdentityBundleFingerprint(input: {
  readonly identityTrustDomain: string;
  readonly userId: string;
  readonly signingPublicKey: Uint8Array;
  readonly encapsulationPublicKey: Uint8Array;
}): Promise<string> {
  requireWellFormed("trust domain", input.identityTrustDomain);
  requireWellFormed("user id", input.userId);
  return identityClient.userIdentityBundleFingerprint({
    identityTrustDomain: input.identityTrustDomain,
    userId: input.userId,
    signingPublicKey: input.signingPublicKey,
    encapsulationPublicKey: input.encapsulationPublicKey,
  }).fingerprint;
}
