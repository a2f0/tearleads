import {
  createEnvelopeClient,
  createPqcClient,
  type EnvelopeServiceClient,
  type PqcServiceClient,
} from "@tearleads/core";
import {
  generateKemKeyPair,
  generateSigningKeyPair,
  type RecipientEntry,
  sign,
  unwrapDek,
  verify,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import {
  type BenchmarkSuite,
  crossCheck,
  type OperationSpec,
  sameBytes,
} from "../suite";

interface PqcFixtures {
  readonly dsaSeed: Uint8Array;
  readonly kemSeed: Uint8Array;
  readonly message: Uint8Array;
  readonly dek: Uint8Array;
  readonly dsaPublicKey: Uint8Array;
  readonly dsaSecretKey: Uint8Array;
  readonly signature: Uint8Array;
  readonly batchItems: {
    readonly signature: Uint8Array;
    readonly message: Uint8Array;
    readonly publicKey: Uint8Array;
  }[];
  readonly kemPublicKey: Uint8Array;
  readonly kemSecretKey: Uint8Array;
  readonly wrappedByCrypto: RecipientEntry[];
}

/** The recipient unwrap as one `EnvelopeService` call. */
function unwrapDekWithCore(
  envelope: EnvelopeServiceClient,
  recipients: readonly RecipientEntry[],
  secretKey: Uint8Array,
): Uint8Array {
  return envelope.unwrapDek({
    recipients: recipients.map((recipient) => ({
      keyFingerprint: recipient.keyFingerprint,
      kemCiphertext: recipient.kemCipherText,
      wrappedKey: recipient.wrappedKey,
    })),
    secretKey,
  }).dek;
}

async function prepareFixtures(
  pqc: PqcServiceClient,
  envelope: EnvelopeServiceClient,
): Promise<PqcFixtures> {
  const dsaSeed = new Uint8Array(32).map((_, i) => i);
  const kemSeed = new Uint8Array(64).map((_, i) => i);
  const message = new Uint8Array(1024).map((_, i) => (i * 31) & 0xff);
  const dek = new Uint8Array(32).map((_, i) => (i * 17 + 5) & 0xff);

  const dsaPair = generateSigningKeyPair(dsaSeed);
  const coreDsaPair = pqc.mlDsa87Keygen({ seed: dsaSeed });
  crossCheck(
    sameBytes(dsaPair.signingPublicKey, coreDsaPair.publicKey) &&
      sameBytes(dsaPair.signingPrivateKey, coreDsaPair.secretKey),
    "ML-DSA-87 keygen differs between @tearleads/crypto and @tearleads/core",
  );

  const signature = sign(message, dsaPair.signingPrivateKey);
  const { signature: coreSignature } = pqc.mlDsa87Sign({
    message,
    secretKey: coreDsaPair.secretKey,
    deterministic: true,
  });
  crossCheck(
    pqc.mlDsa87Verify({
      signature,
      message,
      publicKey: dsaPair.signingPublicKey,
    }).valid && verify(coreSignature, message, dsaPair.signingPublicKey),
    "ML-DSA-87 signatures do not cross-verify between @tearleads/crypto and @tearleads/core",
  );

  const kemPair = generateKemKeyPair(kemSeed);
  const coreKemPair = pqc.mlKem1024Keygen({ seed: kemSeed });
  crossCheck(
    sameBytes(kemPair.publicKey, coreKemPair.publicKey) &&
      sameBytes(kemPair.secretKey, coreKemPair.secretKey),
    "ML-KEM-1024 keygen differs between @tearleads/crypto and @tearleads/core",
  );

  const wrappedByCrypto = await wrapDekForRecipients(dek, [kemPair.publicKey]);
  crossCheck(
    sameBytes(
      unwrapDekWithCore(envelope, wrappedByCrypto, kemPair.secretKey),
      dek,
    ),
    "a DEK wrapped by @tearleads/crypto does not unwrap through @tearleads/core",
  );

  return {
    dsaSeed,
    kemSeed,
    message,
    dek,
    dsaPublicKey: dsaPair.signingPublicKey,
    dsaSecretKey: dsaPair.signingPrivateKey,
    signature,
    batchItems: Array.from({ length: 20 }, () => ({
      signature,
      message,
      publicKey: dsaPair.signingPublicKey,
    })),
    kemPublicKey: kemPair.publicKey,
    kemSecretKey: kemPair.secretKey,
    wrappedByCrypto,
  };
}

function dsaSpecs(pqc: PqcServiceClient, fx: PqcFixtures): OperationSpec[] {
  return [
    {
      id: "ml-dsa-87.keygen",
      group: "ML-DSA-87",
      label: "ML-DSA-87 keygen",
      iterationsPerSample: 15,
      activeBackend: "rust-wasm",
      runActive: () => {
        generateSigningKeyPair(fx.dsaSeed);
      },
      runRust: () => {
        pqc.mlDsa87Keygen({ seed: fx.dsaSeed });
      },
    },
    {
      id: "ml-dsa-87.sign",
      group: "ML-DSA-87",
      label: "ML-DSA-87 sign (1 KB payload, hedged)",
      iterationsPerSample: 10,
      activeBackend: "rust-wasm",
      runActive: () => {
        sign(fx.message, fx.dsaSecretKey);
      },
      runRust: () => {
        pqc.mlDsa87Sign({
          message: fx.message,
          secretKey: fx.dsaSecretKey,
        });
      },
    },
    {
      id: "ml-dsa-87.verify",
      group: "ML-DSA-87",
      label: "ML-DSA-87 verify (1 KB payload)",
      iterationsPerSample: 15,
      activeBackend: "rust-wasm",
      runActive: () => {
        if (!verify(fx.signature, fx.message, fx.dsaPublicKey)) {
          throw new Error("verify failed");
        }
      },
      runRust: () => {
        if (
          !pqc.mlDsa87Verify({
            signature: fx.signature,
            message: fx.message,
            publicKey: fx.dsaPublicKey,
          }).valid
        ) {
          throw new Error("core verify failed");
        }
      },
    },
    {
      id: "ml-dsa-87.verify-batch-20",
      group: "ML-DSA-87",
      label: "ML-DSA-87 verify batch (×20)",
      iterationsPerSample: 2,
      activeBackend: "rust-wasm",
      runActive: () => {
        for (const item of fx.batchItems) {
          if (!verify(item.signature, item.message, item.publicKey)) {
            throw new Error("batch verify failed");
          }
        }
      },
      runRust: () => {
        if (!pqc.mlDsa87VerifyBatch({ items: fx.batchItems }).allValid) {
          throw new Error("core batch verify failed");
        }
      },
    },
  ];
}

function kemSpecs(
  pqc: PqcServiceClient,
  envelope: EnvelopeServiceClient,
  fx: PqcFixtures,
): OperationSpec[] {
  return [
    {
      id: "ml-kem-1024.keygen",
      group: "ML-KEM-1024",
      label: "ML-KEM-1024 keygen",
      iterationsPerSample: 30,
      activeBackend: "rust-wasm",
      runActive: () => {
        generateKemKeyPair(fx.kemSeed);
      },
      runRust: () => {
        pqc.mlKem1024Keygen({ seed: fx.kemSeed });
      },
    },
    {
      id: "ml-kem-1024.wrap-dek",
      group: "ML-KEM-1024",
      label: "ML-KEM-1024 DEK wrap (encaps + AES-GCM)",
      iterationsPerSample: 25,
      activeBackend: "rust-wasm",
      runActive: async () => {
        await wrapDekForRecipients(fx.dek, [fx.kemPublicKey]);
      },
      runRust: () => {
        envelope.wrapDek({
          dek: fx.dek,
          recipients: [{ publicKey: fx.kemPublicKey }],
        });
      },
    },
    {
      id: "ml-kem-1024.unwrap-dek",
      group: "ML-KEM-1024",
      label: "ML-KEM-1024 DEK unwrap (decaps + AES-GCM)",
      iterationsPerSample: 25,
      activeBackend: "rust-wasm",
      runActive: async () => {
        await unwrapDek(fx.wrappedByCrypto, fx.kemSecretKey);
      },
      runRust: () => {
        unwrapDekWithCore(envelope, fx.wrappedByCrypto, fx.kemSecretKey);
      },
    },
  ];
}

/** ML-DSA-87 and ML-KEM-1024, on `@tearleads/core` since `001-pqc-wired`. */
export const pqcSuite: BenchmarkSuite = {
  id: "pqc",
  label: "Post-quantum signatures and key encapsulation",
  async prepare({ transport }) {
    const pqc = createPqcClient(transport);
    const envelope = createEnvelopeClient(transport);
    const fixtures = await prepareFixtures(pqc, envelope);
    return [...dsaSpecs(pqc, fixtures), ...kemSpecs(pqc, envelope, fixtures)];
  },
};
