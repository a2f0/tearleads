import { SeedPhraseStatus } from "@tearleads/core";
import type { EncapsulationKeyPair } from "../encapsulation/generateKeyPair";
import type { SigningKeyPair } from "../signing/generateKeyPair";
import { identityClient } from "./identityClient";

export const IDENTITY_SEED_PHRASE_DERIVATION_SUITE =
  "bip39-english-256-hkdf-sha256-ml-dsa87-ml-kem1024-v1";
export const IDENTITY_SEED_PHRASE_ENTROPY_BYTES = 32;
export const IDENTITY_SEED_PHRASE_STRENGTH_BITS = 256;
export const IDENTITY_SEED_PHRASE_WORDS = 24;

export interface IdentitySeedPhraseKeyPairs {
  readonly encapsulationKeyPair: EncapsulationKeyPair;
  readonly seedPhrase: string;
  readonly signingKeyPair: SigningKeyPair;
}

// The core reads a phrase as UTF-8. A lone surrogate reaches it as U+FFFD, so
// text holding one comes back with U+FFFD in its place and stays invalid.

/** Lowercases a phrase and joins its words with single spaces. */
export function normalizeIdentitySeedPhrase(seedPhrase: string): string {
  return identityClient.normalizeSeedPhrase({ seedPhrase }).seedPhrase;
}

export function validateIdentitySeedPhrase(seedPhrase: string): boolean {
  return (
    identityClient.validateSeedPhrase({ seedPhrase }).status ===
    SeedPhraseStatus.VALID
  );
}

/** A new phrase over 256 bits of entropy from the host CSPRNG. */
export function createIdentitySeedPhrase(): string {
  return identityClient.createSeedPhrase().seedPhrase;
}

export function createIdentitySeedPhraseFromEntropy(
  entropy: Uint8Array,
): string {
  if (entropy.length !== IDENTITY_SEED_PHRASE_ENTROPY_BYTES) {
    throw new Error(
      `Identity seed phrase entropy must be ${IDENTITY_SEED_PHRASE_ENTROPY_BYTES} bytes.`,
    );
  }

  return identityClient.createSeedPhrase({ entropy }).seedPhrase;
}

/**
 * Derives the identity's ML-DSA-87 and ML-KEM-1024 key pairs in one core
 * call: the phrase's entropy and the HKDF-SHA256 key generation seeds stay
 * inside the core.
 */
export function generateIdentityKeyPairsFromSeedPhrase(
  seedPhrase: string,
): IdentitySeedPhraseKeyPairs {
  const response = identityClient.deriveIdentityKeyPairs({ seedPhrase });
  if (response.status === SeedPhraseStatus.WRONG_WORD_COUNT) {
    throw new Error(
      `Identity seed phrase must contain ${IDENTITY_SEED_PHRASE_WORDS} words.`,
    );
  }
  if (response.status !== SeedPhraseStatus.VALID || !response.keyPairs) {
    throw new Error("Identity seed phrase is not a valid BIP39 phrase.");
  }

  const { keyPairs } = response;
  return {
    encapsulationKeyPair: {
      publicKey: keyPairs.encapsulationPublicKey,
      secretKey: keyPairs.encapsulationSecretKey,
    },
    seedPhrase: response.seedPhrase,
    signingKeyPair: {
      signingPublicKey: keyPairs.signingPublicKey,
      signingPrivateKey: keyPairs.signingSecretKey,
    },
  };
}
