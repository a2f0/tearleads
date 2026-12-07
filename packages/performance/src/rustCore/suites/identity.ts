import {
  createIdentityServiceClient,
  type IdentityServiceClient,
  SeedPhraseStatus,
} from "@tearleads/core";
import {
  computeUserIdentityBundleFingerprint,
  createIdentitySeedPhraseFromEntropy,
  generateIdentityKeyPairsFromSeedPhrase,
  generateKemKeyPair,
  generateSigningKeyPair,
  hkdfSha256,
  IDENTITY_SEED_PHRASE_WORDS,
  normalizeIdentitySeedPhrase,
  sha256Hex,
  validateIdentitySeedPhrase,
} from "@tearleads/crypto";
import {
  type BenchmarkSuite,
  crossCheck,
  type OperationSpec,
  patternBytes,
  type SuiteContext,
  sameBytes,
} from "../suite";

const ZERO_ENTROPY_PHRASE = `${"abandon ".repeat(23)}art`;
const IDENTITY_SEED_SALT = "tearleads.identity-seed-phrase.hkdf-salt.v1";

interface IdentityFixtures {
  readonly entropy: Uint8Array;
  readonly seedPhrase: string;
  /** What a person types back: mixed case and uneven spacing. */
  readonly typedSeedPhrase: string;
  readonly identity: {
    readonly identityTrustDomain: string;
    readonly userId: string;
    readonly signingPublicKey: Uint8Array;
    readonly encapsulationPublicKey: Uint8Array;
  };
}

function prepareFixtures(): IdentityFixtures {
  const entropy = patternBytes(32, 37, 19);
  const seedPhrase = createIdentitySeedPhraseFromEntropy(entropy);
  const keyPairs = generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
  return {
    entropy,
    seedPhrase,
    typedSeedPhrase: `  ${seedPhrase.toUpperCase().replaceAll(" ", "  ")} `,
    identity: {
      identityTrustDomain: "https://api.example.test",
      userId: "11111111-1111-4111-8111-111111111111",
      signingPublicKey: keyPairs.signingKeyPair.signingPublicKey,
      encapsulationPublicKey: keyPairs.encapsulationKeyPair.publicKey,
    },
  };
}

function checkSeedPhrases(
  core: IdentityServiceClient,
  fx: IdentityFixtures,
): void {
  crossCheck(
    createIdentitySeedPhraseFromEntropy(new Uint8Array(32)) ===
      ZERO_ENTROPY_PHRASE &&
      core.createSeedPhrase({ entropy: fx.entropy }).seedPhrase ===
        fx.seedPhrase,
    "entropy does not encode to the BIP-39 reference phrase on both arms",
  );
  crossCheck(
    fx.seedPhrase.split(" ").length === IDENTITY_SEED_PHRASE_WORDS &&
      validateIdentitySeedPhrase(fx.typedSeedPhrase) &&
      normalizeIdentitySeedPhrase(fx.typedSeedPhrase) === fx.seedPhrase &&
      core.validateSeedPhrase({ seedPhrase: fx.typedSeedPhrase }).status ===
        SeedPhraseStatus.VALID,
    "a typed seed phrase does not validate and normalize to its canonical form",
  );
}

/** The derivation suite: HKDF-SHA256 over the entropy, one info per key. */
function checkKeyPairs(core: IdentityServiceClient, fx: IdentityFixtures) {
  const signingSeed = hkdfSha256(
    fx.entropy,
    IDENTITY_SEED_SALT,
    "tearleads.identity-seed-phrase.ml-dsa87-signing-seed.v1",
    32,
  );
  const encapsulationSeed = hkdfSha256(
    fx.entropy,
    IDENTITY_SEED_SALT,
    "tearleads.identity-seed-phrase.ml-kem1024-encapsulation-seed.v1",
    64,
  );
  const expectedSigning = generateSigningKeyPair(signingSeed).signingPublicKey;
  const expectedEncapsulation = generateKemKeyPair(encapsulationSeed).publicKey;
  const coreKeyPairs = core.deriveIdentityKeyPairs({
    seedPhrase: fx.seedPhrase,
  }).keyPairs;
  crossCheck(
    sameBytes(expectedSigning, fx.identity.signingPublicKey) &&
      sameBytes(expectedEncapsulation, fx.identity.encapsulationPublicKey) &&
      coreKeyPairs !== undefined &&
      sameBytes(expectedSigning, coreKeyPairs.signingPublicKey) &&
      sameBytes(expectedEncapsulation, coreKeyPairs.encapsulationPublicKey),
    "seed-phrase key pairs differ from the documented HKDF derivation",
  );
}

/** The identity-link v1 commitment, written out apart from the core's frame. */
async function checkBundleFingerprint(
  core: IdentityServiceClient,
  { identity }: IdentityFixtures,
): Promise<void> {
  const expected = sha256Hex(
    JSON.stringify([
      "tearleads.identity-link.v1",
      identity.identityTrustDomain,
      identity.userId,
      "ML-DSA-87",
      Buffer.from(identity.signingPublicKey).toString("base64"),
      "ML-KEM-1024",
      Buffer.from(identity.encapsulationPublicKey).toString("base64"),
    ]),
  );
  crossCheck(
    (await computeUserIdentityBundleFingerprint(identity)) === expected &&
      core.userIdentityBundleFingerprint(identity).fingerprint === expected,
    "the identity bundle fingerprint differs from its documented JSON tuple",
  );
}

function seedPhraseSpecs(
  core: IdentityServiceClient,
  fx: IdentityFixtures,
): OperationSpec[] {
  return [
    {
      id: "identity.seed-phrase-from-entropy",
      group: "BIP-39",
      label: "Seed phrase from 32 B entropy (24 words)",
      iterationsPerSample: 900,
      activeBackend: "rust-wasm",
      runActive: () => {
        createIdentitySeedPhraseFromEntropy(fx.entropy);
      },
      runRust: () => {
        core.createSeedPhrase({ entropy: fx.entropy });
      },
    },
    {
      id: "identity.seed-phrase-validate",
      group: "BIP-39",
      label: "Seed phrase validate (24 typed words)",
      iterationsPerSample: 180,
      activeBackend: "rust-wasm",
      runActive: () => {
        if (!validateIdentitySeedPhrase(fx.typedSeedPhrase)) {
          throw new Error("seed phrase validation failed");
        }
      },
      runRust: () => {
        const { status } = core.validateSeedPhrase({
          seedPhrase: fx.typedSeedPhrase,
        });
        if (status !== SeedPhraseStatus.VALID) {
          throw new Error("seed phrase validation failed");
        }
      },
    },
  ];
}

function identityKeySpecs(
  core: IdentityServiceClient,
  fx: IdentityFixtures,
): OperationSpec[] {
  return [
    {
      id: "identity.key-pairs-from-seed-phrase",
      group: "Identity keys",
      label: "ML-DSA-87 + ML-KEM-1024 key pairs from a seed phrase",
      iterationsPerSample: 60,
      activeBackend: "rust-wasm",
      runActive: () => {
        generateIdentityKeyPairsFromSeedPhrase(fx.seedPhrase);
      },
      runRust: () => {
        core.deriveIdentityKeyPairs({ seedPhrase: fx.seedPhrase });
      },
    },
    {
      id: "identity.bundle-fingerprint",
      group: "Identity keys",
      label: "User identity bundle fingerprint",
      iterationsPerSample: 900,
      activeBackend: "rust-wasm",
      runActive: async () => {
        await computeUserIdentityBundleFingerprint(fx.identity);
      },
      runRust: () => {
        core.userIdentityBundleFingerprint(fx.identity);
      },
    },
  ];
}

async function prepare(
  context: SuiteContext,
): Promise<readonly OperationSpec[]> {
  const core = createIdentityServiceClient(context.transport);
  const fx = prepareFixtures();
  checkSeedPhrases(core, fx);
  checkKeyPairs(core, fx);
  await checkBundleFingerprint(core, fx);
  return [...seedPhraseSpecs(core, fx), ...identityKeySpecs(core, fx)];
}

/** Slice 1B: seed phrases, identity keys, and the bundle fingerprint on `IdentityService`. */
export const identitySuite: BenchmarkSuite = {
  id: "identity",
  label: "Seed phrases and identity keys",
  prepare,
};
