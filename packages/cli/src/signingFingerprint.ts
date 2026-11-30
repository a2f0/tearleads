import {
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
} from "@tearleads/crypto";

/** A signing fingerprint: the SHA-256 of a signing public key, in hex. */
const SIGNING_FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/u;

/** Default prefix length shown for a signing fingerprint in CLI output. */
export const SHORT_FINGERPRINT_LENGTH = 12;

export function isSigningFingerprint(value: string): boolean {
  return SIGNING_FINGERPRINT_PATTERN.test(value);
}

/** First `length` hex characters of a signing fingerprint. */
export function shortFingerprint(
  signingFingerprint: string,
  length = SHORT_FINGERPRINT_LENGTH,
): string {
  return signingFingerprint.slice(0, length);
}

/**
 * Derives an identity's signing fingerprint from its normalized recovery key
 * and wipes the private keys immediately after.
 */
export async function deriveSigningFingerprint(
  recoveryKey: string,
): Promise<string> {
  const { encapsulationKeyPair, signingKeyPair } =
    generateIdentityKeyPairsFromSeedPhrase(recoveryKey);
  try {
    return await toFingerprint(signingKeyPair.signingPublicKey);
  } finally {
    signingKeyPair.signingPrivateKey.fill(0);
    encapsulationKeyPair.secretKey.fill(0);
  }
}
