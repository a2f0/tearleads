import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { cpus } from "node:os";
import { resolve } from "node:path";
import { createPqcServiceClient, type PqcServiceClient } from "@tearleads/core";
import { loadLocalWasmTransport } from "@tearleads/core/bun";
import {
  generateKemKeyPair,
  generateSigningKeyPair,
  sign,
  unwrapDek,
  verify,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { repositoryRoot } from "../reportFiles";
import type {
  ActiveCryptoBackend,
  RustCoreOperationBenchmark,
  RustCoreRunEntry,
  RustCoreWasmSize,
} from "./schema";
import { measureMedianOpMs, round2, summarizeRunTotals } from "./stats";

const AES_GCM_IV_BYTES = 12;

export interface RunRustCoreBenchmarksOptions {
  readonly id: string;
  readonly label: string;
  readonly samples: number;
  readonly activeBackend: ActiveCryptoBackend;
  readonly pr?: number;
  /** Optional baseline latencies from an earlier JS run when `activeBackend === "rust-wasm"`. */
  readonly baselineJsById?: Readonly<Record<string, number>>;
}

function currentRevision(): string {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  }).trim();
}

async function readWasmSize(): Promise<RustCoreWasmSize> {
  const wasmPath = resolve(
    repositoryRoot,
    "packages/core/pkg/tearleads_wasm_bg.wasm",
  );
  let raw: Buffer;
  try {
    raw = await readFile(wasmPath);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      throw new Error(
        `Missing built WASM artifact at ${wasmPath}. Run: bun run --filter @tearleads/core build`,
      );
    }
    throw error;
  }
  const gzipped = Bun.gzipSync(new Uint8Array(raw));
  return {
    rawBytes: raw.byteLength,
    gzipBytes: gzipped.byteLength,
  };
}

async function toSha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes.slice()),
  );
  return Buffer.from(digest).toString("hex");
}

const ML_KEM1024_PK_OFFSET = 1536;
const ML_KEM1024_PUBLIC_KEY_BYTES = 1568;
const ML_KEM1024_SECRET_KEY_BYTES = 3168;
const ML_KEM1024_CIPHERTEXT_BYTES = 1568;
const AES_GCM_TAG_BYTES = 16;

interface WrappedRecipient {
  readonly keyFingerprint: string;
  readonly kemCipherText: Uint8Array;
  readonly wrappedKey: Uint8Array;
}

async function wrapDekWithCore(
  pqc: PqcServiceClient,
  dek: Uint8Array,
  publicKey: Uint8Array,
): Promise<WrappedRecipient[]> {
  if (dek.length === 0) {
    throw new Error("Wrapped key material must not be empty");
  }
  if (publicKey.length !== ML_KEM1024_PUBLIC_KEY_BYTES) {
    throw new Error("Recipient public key has invalid length");
  }
  const keyFingerprint = await toSha256Hex(publicKey);
  const { ciphertext, sharedSecret } = pqc.mlKem1024Encapsulate({
    publicKey,
    seed: crypto.getRandomValues(new Uint8Array(32)),
  });
  const wrappingKey = await crypto.subtle.importKey(
    "raw",
    sharedSecret.slice(),
    "AES-GCM",
    false,
    ["encrypt"],
  );
  const iv = ciphertext.slice(0, AES_GCM_IV_BYTES);
  const wrappedKey = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      wrappingKey,
      dek.slice(),
    ),
  );
  return [
    {
      keyFingerprint,
      kemCipherText: ciphertext,
      wrappedKey,
    },
  ];
}

async function unwrapDekWithCore(
  pqc: PqcServiceClient,
  recipients: readonly WrappedRecipient[],
  secretKey: Uint8Array,
): Promise<Uint8Array> {
  if (secretKey.length !== ML_KEM1024_SECRET_KEY_BYTES) {
    throw new Error("ML-KEM-1024 secret key has invalid length");
  }
  const publicKey = secretKey.slice(
    ML_KEM1024_PK_OFFSET,
    ML_KEM1024_PK_OFFSET + ML_KEM1024_PUBLIC_KEY_BYTES,
  );
  const keyFingerprint = await toSha256Hex(publicKey);
  const recipient = recipients.find((r) => r.keyFingerprint === keyFingerprint);
  if (!recipient) {
    throw new Error("No matching recipient entry found for this secret key");
  }
  const { kemCipherText, wrappedKey } = recipient;
  if (kemCipherText.length !== ML_KEM1024_CIPHERTEXT_BYTES) {
    throw new Error("Recipient KEM ciphertext has invalid length");
  }
  if (wrappedKey.length < AES_GCM_TAG_BYTES) {
    throw new Error("Wrapped key ciphertext is too short");
  }
  const { sharedSecret } = pqc.mlKem1024Decapsulate({
    ciphertext: kemCipherText,
    secretKey,
  });
  const wrappingKey = await crypto.subtle.importKey(
    "raw",
    sharedSecret.slice(),
    "AES-GCM",
    false,
    ["decrypt"],
  );
  const iv = kemCipherText.slice(0, AES_GCM_IV_BYTES);
  const dek = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      wrappingKey,
      wrappedKey.slice(),
    ),
  );
  if (dek.length === 0) {
    throw new Error("Wrapped key material is empty");
  }
  return dek;
}

interface OperationSpec {
  readonly id: string;
  readonly slice: string;
  readonly label: string;
  readonly iterationsPerSample: number;
  readonly runActive: () => void | Promise<void>;
  readonly runWasm: () => void | Promise<void>;
}

interface BenchFixtures {
  readonly dsaSeed: Uint8Array;
  readonly kemSeed: Uint8Array;
  readonly message: Uint8Array;
  readonly dek: Uint8Array;
  readonly dsaPublicKey: Uint8Array;
  readonly dsaSecretKey: Uint8Array;
  readonly signature: Uint8Array;
  readonly batchItems: readonly {
    readonly signature: Uint8Array;
    readonly message: Uint8Array;
    readonly publicKey: Uint8Array;
  }[];
  readonly kemPublicKey: Uint8Array;
  readonly kemSecretKey: Uint8Array;
  readonly wrappedByCrypto: Awaited<ReturnType<typeof wrapDekForRecipients>>;
}

async function prepareFixtures(pqc: PqcServiceClient): Promise<BenchFixtures> {
  const dsaSeed = new Uint8Array(32).map((_, i) => i);
  const kemSeed = new Uint8Array(64).map((_, i) => i);
  const message = new Uint8Array(1024).map((_, i) => (i * 31) & 0xff);
  const dek = new Uint8Array(32).map((_, i) => (i * 17 + 5) & 0xff);

  const dsaPair = generateSigningKeyPair(dsaSeed);
  const coreDsaPair = pqc.mlDsa87Keygen({ seed: dsaSeed });
  if (
    Buffer.compare(dsaPair.signingPublicKey, coreDsaPair.publicKey) !== 0 ||
    Buffer.compare(dsaPair.signingPrivateKey, coreDsaPair.secretKey) !== 0
  ) {
    throw new Error(
      "ML-DSA-87 keygen mismatch between @tearleads/crypto and @tearleads/core",
    );
  }

  const signature = sign(message, dsaPair.signingPrivateKey);
  const { signature: coreSignature } = pqc.mlDsa87Sign({
    message,
    secretKey: coreDsaPair.secretKey,
    deterministic: true,
  });
  if (
    !pqc.mlDsa87Verify({
      signature,
      message,
      publicKey: dsaPair.signingPublicKey,
    }).valid ||
    !verify(coreSignature, message, dsaPair.signingPublicKey)
  ) {
    throw new Error(
      "ML-DSA-87 cross-verification failed between @tearleads/crypto and @tearleads/core",
    );
  }

  const kemPair = generateKemKeyPair(kemSeed);
  const coreKemPair = pqc.mlKem1024Keygen({ seed: kemSeed });
  if (
    Buffer.compare(kemPair.publicKey, coreKemPair.publicKey) !== 0 ||
    Buffer.compare(kemPair.secretKey, coreKemPair.secretKey) !== 0
  ) {
    throw new Error(
      "ML-KEM-1024 keygen mismatch between @tearleads/crypto and @tearleads/core",
    );
  }

  const wrappedByCrypto = await wrapDekForRecipients(dek, [kemPair.publicKey]);
  const unwrappedByCore = await unwrapDekWithCore(
    pqc,
    wrappedByCrypto,
    kemPair.secretKey,
  );
  if (Buffer.compare(unwrappedByCore, dek) !== 0) {
    throw new Error(
      "ML-KEM-1024 cross-decapsulation failed between @tearleads/crypto and @tearleads/core",
    );
  }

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

function buildDsaSpecs(
  pqc: PqcServiceClient,
  fx: BenchFixtures,
): readonly OperationSpec[] {
  return [
    {
      id: "ml-dsa-87.keygen",
      slice: "ML-DSA-87",
      label: "ML-DSA-87 keygen",
      iterationsPerSample: 15,
      runActive: () => {
        generateSigningKeyPair(fx.dsaSeed);
      },
      runWasm: () => {
        pqc.mlDsa87Keygen({ seed: fx.dsaSeed });
      },
    },
    {
      id: "ml-dsa-87.sign",
      slice: "ML-DSA-87",
      label: "ML-DSA-87 sign (1 KB payload, hedged)",
      iterationsPerSample: 10,
      runActive: () => {
        sign(fx.message, fx.dsaSecretKey);
      },
      runWasm: () => {
        pqc.mlDsa87Sign({
          message: fx.message,
          secretKey: fx.dsaSecretKey,
          randomness: crypto.getRandomValues(new Uint8Array(32)),
        });
      },
    },
    {
      id: "ml-dsa-87.verify",
      slice: "ML-DSA-87",
      label: "ML-DSA-87 verify (1 KB payload)",
      iterationsPerSample: 15,
      runActive: () => {
        if (!verify(fx.signature, fx.message, fx.dsaPublicKey)) {
          throw new Error("verify failed");
        }
      },
      runWasm: () => {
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
      slice: "ML-DSA-87",
      label: "ML-DSA-87 verify batch (×20)",
      iterationsPerSample: 2,
      runActive: () => {
        for (const item of fx.batchItems) {
          if (!verify(item.signature, item.message, item.publicKey)) {
            throw new Error("batch verify failed");
          }
        }
      },
      runWasm: () => {
        if (!pqc.mlDsa87VerifyBatch({ items: [...fx.batchItems] }).allValid) {
          throw new Error("core batch verify failed");
        }
      },
    },
  ];
}

function buildKemSpecs(
  pqc: PqcServiceClient,
  fx: BenchFixtures,
): readonly OperationSpec[] {
  return [
    {
      id: "ml-kem-1024.keygen",
      slice: "ML-KEM-1024",
      label: "ML-KEM-1024 keygen",
      iterationsPerSample: 30,
      runActive: () => {
        generateKemKeyPair(fx.kemSeed);
      },
      runWasm: () => {
        pqc.mlKem1024Keygen({ seed: fx.kemSeed });
      },
    },
    {
      id: "ml-kem-1024.wrap-dek",
      slice: "ML-KEM-1024",
      label: "ML-KEM-1024 DEK wrap (encaps + AES-GCM)",
      iterationsPerSample: 25,
      runActive: async () => {
        await wrapDekForRecipients(fx.dek, [fx.kemPublicKey]);
      },
      runWasm: async () => {
        await wrapDekWithCore(pqc, fx.dek, fx.kemPublicKey);
      },
    },
    {
      id: "ml-kem-1024.unwrap-dek",
      slice: "ML-KEM-1024",
      label: "ML-KEM-1024 DEK unwrap (decaps + AES-GCM)",
      iterationsPerSample: 25,
      runActive: async () => {
        await unwrapDek(fx.wrappedByCrypto, fx.kemSecretKey);
      },
      runWasm: async () => {
        await unwrapDekWithCore(pqc, fx.wrappedByCrypto, fx.kemSecretKey);
      },
    },
  ];
}

async function measureSpec(
  spec: OperationSpec,
  options: RunRustCoreBenchmarksOptions,
): Promise<RustCoreOperationBenchmark> {
  const activeCryptoMs = await measureMedianOpMs(
    spec.runActive,
    spec.iterationsPerSample,
    options.samples,
  );
  const rustWasmMs = await measureMedianOpMs(
    spec.runWasm,
    spec.iterationsPerSample,
    options.samples,
  );
  const jsBaselineMs =
    options.activeBackend === "js"
      ? activeCryptoMs
      : (options.baselineJsById?.[spec.id] ?? activeCryptoMs);
  return {
    id: spec.id,
    slice: spec.slice,
    label: spec.label,
    unit: "ms",
    iterationsPerSample: spec.iterationsPerSample,
    samples: options.samples,
    jsBaselineMs,
    rustWasmMs,
    activeCryptoMs,
    speedup: round2(jsBaselineMs / Math.max(rustWasmMs, 0.0001)),
    activeSpeedup: round2(jsBaselineMs / Math.max(activeCryptoMs, 0.0001)),
    activeBackend: options.activeBackend,
  };
}

export async function runRustCoreBenchmarks(
  options: RunRustCoreBenchmarksOptions,
): Promise<RustCoreRunEntry> {
  const transport = await loadLocalWasmTransport();
  const pqc = createPqcServiceClient(transport);
  const [wasm, fixtures] = await Promise.all([
    readWasmSize(),
    prepareFixtures(pqc),
  ]);
  const specs = [
    ...buildDsaSpecs(pqc, fixtures),
    ...buildKemSpecs(pqc, fixtures),
  ];
  const operations: RustCoreOperationBenchmark[] = [];
  for (const spec of specs) {
    operations.push(await measureSpec(spec, options));
  }

  const totals = summarizeRunTotals(operations);
  return {
    id: options.id,
    label: options.label,
    recordedAt: new Date().toISOString(),
    revision: currentRevision(),
    ...(options.pr === undefined ? {} : { pr: options.pr }),
    runtime: {
      bun: Bun.version,
      platform: process.platform,
      arch: process.arch,
      cpu: cpus()[0]?.model ?? null,
    },
    wasm,
    ...totals,
    operations,
  };
}
