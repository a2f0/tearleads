import {
  generateIdentityKeyPairsFromSeedPhrase,
  type IdentitySeedPhraseKeyPairs,
  toFingerprint,
} from "@tearleads/crypto";

/** A signing fingerprint: the SHA-256 of a signing public key, in hex. */
const SIGNING_FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/u;

/** Default prefix length shown for a signing fingerprint in CLI output. */
export const SHORT_FINGERPRINT_LENGTH = 12;

export interface DerivedIdentity extends IdentitySeedPhraseKeyPairs {
  readonly signingFingerprint: string;
  /** Wipes both derived private keys in place. */
  wipe(): void;
}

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
 * Derives an identity's key pairs and signing fingerprint once from its
 * recovery key. Call `wipe()` once no consumer needs the private keys.
 */
export async function deriveIdentity(
  recoveryKey: string,
): Promise<DerivedIdentity> {
  const derived = generateIdentityKeyPairsFromSeedPhrase(recoveryKey);
  const wipe = () => {
    derived.signingKeyPair.signingPrivateKey.fill(0);
    derived.encapsulationKeyPair.secretKey.fill(0);
  };
  try {
    const signingFingerprint = await toFingerprint(
      derived.signingKeyPair.signingPublicKey,
    );
    return { ...derived, signingFingerprint, wipe };
  } catch (error) {
    wipe();
    throw error;
  }
}

/**
 * Derives an identity's signing fingerprint from its normalized recovery key
 * and wipes the private keys immediately after.
 */
export async function deriveSigningFingerprint(
  recoveryKey: string,
): Promise<string> {
  const derived = await deriveIdentity(recoveryKey);
  try {
    return derived.signingFingerprint;
  } finally {
    derived.wipe();
  }
}
