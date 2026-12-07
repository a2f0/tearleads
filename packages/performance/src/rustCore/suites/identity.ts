import {
  computeUserIdentityBundleFingerprint,
  createIdentitySeedPhraseFromEntropy,
  generateIdentityKeyPairsFromSeedPhrase,
  generateKemKeyPair,
  generateSigningKeyPair,
  hkdfSha256,
  IDENTITY_SEED_PHRASE_WORDS,
  normalizeIdentitySeedPhrase,
  validateIdentitySeedPhrase,
} from "@tearleads/crypto";
import {
  type BenchmarkSuite,
  crossCheck,
  type OperationSpec,
  patternBytes,
  sameBytes,
} from "../suite";

const ZERO_ENTROPY_PHRASE = `${"abandon ".repeat(23)}art`;
const IDENTITY_SEED_SALT = "tearleads.identity-seed-phrase.hkdf-salt.v1";

async function prepare(): Promise<readonly OperationSpec[]> {
  const entropy = patternBytes(32, 37, 19);
  const seedPhrase = createIdentitySeedPhraseFromEntropy(entropy);
  // What a person types back: mixed case and uneven spacing.
  const typedSeedPhrase = `  ${seedPhrase.toUpperCase().replaceAll(" ", "  ")} `;
  const keyPairs = generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
  const identity = {
    identityTrustDomain: "https://api.example.test",
    userId: "11111111-1111-4111-8111-111111111111",
    signingPublicKey: keyPairs.signingKeyPair.signingPublicKey,
    encapsulationPublicKey: keyPairs.encapsulationKeyPair.publicKey,
  };

  crossCheck(
    createIdentitySeedPhraseFromEntropy(new Uint8Array(32)) ===
      ZERO_ENTROPY_PHRASE,
    "the all-zero entropy does not encode to the BIP-39 reference phrase",
  );
  crossCheck(
    seedPhrase.split(" ").length === IDENTITY_SEED_PHRASE_WORDS &&
      validateIdentitySeedPhrase(typedSeedPhrase) &&
      normalizeIdentitySeedPhrase(typedSeedPhrase) === seedPhrase,
    "a typed seed phrase does not validate and normalize to its canonical form",
  );
  // The derivation suite: HKDF-SHA256 over the entropy, one info per key.
  const signingSeed = hkdfSha256(
    entropy,
    IDENTITY_SEED_SALT,
    "tearleads.identity-seed-phrase.ml-dsa87-signing-seed.v1",
    32,
  );
  const encapsulationSeed = hkdfSha256(
    entropy,
    IDENTITY_SEED_SALT,
    "tearleads.identity-seed-phrase.ml-kem1024-encapsulation-seed.v1",
    64,
  );
  crossCheck(
    sameBytes(
      generateSigningKeyPair(signingSeed).signingPublicKey,
      identity.signingPublicKey,
    ) &&
      sameBytes(
        generateKemKeyPair(encapsulationSeed).publicKey,
        identity.encapsulationPublicKey,
      ),
    "seed-phrase key pairs differ from the documented HKDF derivation",
  );

  return [
    {
      id: "identity.seed-phrase-from-entropy",
      group: "BIP-39",
      label: "Seed phrase from 32 B entropy (24 words)",
      iterationsPerSample: 900,
      activeBackend: "js",
      runActive: () => {
        createIdentitySeedPhraseFromEntropy(entropy);
      },
    },
    {
      id: "identity.seed-phrase-validate",
      group: "BIP-39",
      label: "Seed phrase validate (24 typed words)",
      iterationsPerSample: 180,
      activeBackend: "js",
      runActive: () => {
        if (!validateIdentitySeedPhrase(typedSeedPhrase)) {
          throw new Error("seed phrase validation failed");
        }
      },
    },
    {
      id: "identity.key-pairs-from-seed-phrase",
      group: "Identity keys",
      label: "ML-DSA-87 + ML-KEM-1024 key pairs from a seed phrase",
      iterationsPerSample: 60,
      activeBackend: "js",
      runActive: () => {
        generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
      },
    },
    {
      id: "identity.bundle-fingerprint",
      group: "Identity keys",
      label: "User identity bundle fingerprint",
      iterationsPerSample: 900,
      activeBackend: "js",
      runActive: async () => {
        await computeUserIdentityBundleFingerprint(identity);
      },
    },
  ];
}

/** Slice 1B: the `@scure/bip39` and seed derivation path behind `IdentityService`. */
export const identitySuite: BenchmarkSuite = {
  id: "identity",
  label: "Seed phrases and identity keys",
  prepare,
};
