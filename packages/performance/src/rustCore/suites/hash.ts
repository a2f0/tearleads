import {
  createHashServiceClient,
  type HashServiceClient,
} from "@tearleads/core";
import {
  bytesToHex,
  createIncrementalSha256,
  hexToBytes,
  hkdfSha256,
  hmacSha256,
  sha256Hex,
  toFingerprint,
} from "@tearleads/crypto";
import {
  type BenchmarkSuite,
  crossCheck,
  type OperationSpec,
  patternBytes,
  type SuiteContext,
  sameBytes,
} from "../suite";

const CHUNK_BYTES = 4 * 1024;
const LARGE_BYTES = 64 * 1024;
const utf8 = new TextEncoder();

function incrementalDigestHex(data: Uint8Array): string {
  const hash = createIncrementalSha256();
  for (let offset = 0; offset < data.byteLength; offset += CHUNK_BYTES) {
    hash.update(data.subarray(offset, offset + CHUNK_BYTES));
  }
  return bytesToHex(hash.digest());
}

/** The same chunks through the service, carrying the stream state per call. */
function streamedDigest(hash: HashServiceClient, data: Uint8Array): Uint8Array {
  let state: Uint8Array = new Uint8Array();
  let offset = 0;
  for (; offset + CHUNK_BYTES < data.byteLength; offset += CHUNK_BYTES) {
    state = hash.sha256StreamUpdate({
      state,
      data: data.subarray(offset, offset + CHUNK_BYTES),
    }).state;
  }
  return hash.sha256StreamFinalize({ state, data: data.subarray(offset) })
    .digest;
}

/** Published vectors, so a baseline is never recorded for a wrong digest. */
function checkKnownVectors(): void {
  crossCheck(
    sha256Hex("abc") ===
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    "SHA-256 does not match the FIPS 180-4 'abc' vector",
  );
  crossCheck(
    bytesToHex(
      hmacSha256(utf8.encode("Jefe"), "what do ya want for nothing?"),
    ) === "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    "HMAC-SHA256 does not match RFC 4231 test case 2",
  );
  crossCheck(
    bytesToHex(
      hkdfSha256(
        new Uint8Array(22).fill(0x0b),
        hexToBytes("000102030405060708090a0b0c"),
        hexToBytes("f0f1f2f3f4f5f6f7f8f9"),
        42,
      ),
    ) ===
      "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
    "HKDF-SHA256 does not match RFC 5869 test case 1",
  );
}

interface HashFixtures {
  readonly small: Uint8Array;
  readonly large: Uint8Array;
  readonly message: Uint8Array;
  readonly key: Uint8Array;
  readonly salt: Uint8Array;
  readonly info: Uint8Array;
  readonly publicKey: Uint8Array;
}

function buildFixtures(): HashFixtures {
  return {
    small: patternBytes(32),
    large: patternBytes(LARGE_BYTES),
    message: patternBytes(1024, 17, 3),
    key: patternBytes(32, 13, 1),
    salt: utf8.encode("tearleads.benchmark.hkdf-salt.v1"),
    info: utf8.encode("tearleads.benchmark.hkdf-info.v1"),
    // An ML-KEM-1024 public key's length: the input most fingerprints hash.
    publicKey: patternBytes(1568, 29, 11),
  };
}

/** `@tearleads/crypto` and `@tearleads/core` agree on every fixture. */
async function checkAgainstCore(
  hash: HashServiceClient,
  { large, message, key, salt, info, publicKey }: HashFixtures,
): Promise<void> {
  const largeHex = sha256Hex(large);
  crossCheck(
    bytesToHex(hash.sha256({ data: large }).digest) === largeHex,
    "SHA-256 differs between @tearleads/crypto and @tearleads/core",
  );
  crossCheck(
    incrementalDigestHex(large) === largeHex &&
      bytesToHex(streamedDigest(hash, large)) === largeHex,
    "incremental SHA-256 differs from the one-shot digest",
  );
  crossCheck(
    (await toFingerprint(publicKey)) ===
      bytesToHex(hash.sha256({ data: publicKey }).digest),
    "fingerprint differs from the SHA-256 digest of @tearleads/core",
  );
  crossCheck(
    sameBytes(
      hash.hmacSha256({ key, data: message }).tag,
      hmacSha256(key, message),
    ),
    "HMAC-SHA256 differs between @tearleads/crypto and @tearleads/core",
  );
  crossCheck(
    sameBytes(
      hash.hkdfSha256({ ikm: key, salt, info, length: 64 }).okm,
      hkdfSha256(key, salt, info, 64),
    ),
    "HKDF-SHA256 differs between @tearleads/crypto and @tearleads/core",
  );
}

function sha256Operations(
  hash: HashServiceClient,
  { small, large, publicKey }: HashFixtures,
): readonly OperationSpec[] {
  return [
    {
      id: "hash.sha256-32b",
      group: "SHA-256",
      label: "SHA-256 hex digest (32 B)",
      iterationsPerSample: 30000,
      activeBackend: "rust-wasm",
      runActive: () => {
        sha256Hex(small);
      },
      runRust: () => {
        hash.sha256({ data: small });
      },
    },
    {
      id: "hash.sha256-64kb",
      group: "SHA-256",
      label: "SHA-256 hex digest (64 KB)",
      iterationsPerSample: 300,
      activeBackend: "rust-wasm",
      runActive: () => {
        sha256Hex(large);
      },
      runRust: () => {
        hash.sha256({ data: large });
      },
    },
    {
      id: "hash.sha256-incremental-64kb",
      group: "SHA-256",
      label: "Incremental SHA-256 (64 KB in 4 KB chunks)",
      iterationsPerSample: 300,
      activeBackend: "rust-wasm",
      runActive: () => {
        incrementalDigestHex(large);
      },
      runRust: () => {
        streamedDigest(hash, large);
      },
    },
    {
      id: "hash.fingerprint",
      group: "SHA-256",
      label: "Key fingerprint (1,568 B public key)",
      iterationsPerSample: 6000,
      // `toFingerprint` is still WebCrypto: see the note on the suite.
      activeBackend: "js",
      runActive: async () => {
        await toFingerprint(publicKey);
      },
      runRust: () => {
        hash.sha256({ data: publicKey });
      },
    },
  ];
}

function keyedOperations(
  hash: HashServiceClient,
  { message, key, salt, info }: HashFixtures,
): readonly OperationSpec[] {
  return [
    {
      id: "hash.hmac-sha256",
      group: "HMAC-SHA256",
      label: "HMAC-SHA256 (32 B key, 1 KB message)",
      iterationsPerSample: 9000,
      activeBackend: "rust-wasm",
      runActive: () => {
        hmacSha256(key, message);
      },
      runRust: () => {
        hash.hmacSha256({ key, data: message });
      },
    },
    {
      id: "hash.hkdf-sha256",
      group: "HKDF-SHA256",
      label: "HKDF-SHA256 (32 B input, 64 B output)",
      iterationsPerSample: 12000,
      activeBackend: "rust-wasm",
      runActive: () => {
        hkdfSha256(key, salt, info, 64);
      },
      runRust: () => {
        hash.hkdfSha256({ ikm: key, salt, info, length: 64 });
      },
    },
  ];
}

async function prepare({
  transport,
}: SuiteContext): Promise<readonly OperationSpec[]> {
  const fixtures = buildFixtures();
  const hash = createHashServiceClient(transport);
  checkKnownVectors();
  await checkAgainstCore(hash, fixtures);
  return [
    ...sha256Operations(hash, fixtures),
    ...keyedOperations(hash, fixtures),
  ];
}

/**
 * Slice 1A: SHA-256, HMAC-SHA256, and HKDF-SHA256 on `HashService`.
 *
 * Fingerprints stay on WebCrypto. `toFingerprint` computes every canonical
 * keying hash, and callers rely on its digest settling in a later task: with
 * a synchronous digest the app's dual-pane restore tests stop converging.
 */
export const hashSuite: BenchmarkSuite = {
  id: "hash",
  label: "Hashing and key derivation",
  prepare,
};
