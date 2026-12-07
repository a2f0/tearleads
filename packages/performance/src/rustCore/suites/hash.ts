import { createCoreServiceClient } from "@tearleads/core";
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

async function prepare({
  transport,
}: SuiteContext): Promise<readonly OperationSpec[]> {
  const small = patternBytes(32);
  const large = patternBytes(LARGE_BYTES);
  const message = patternBytes(1024, 17, 3);
  const key = patternBytes(32, 13, 1);
  const salt = utf8.encode("tearleads.benchmark.hkdf-salt.v1");
  const info = utf8.encode("tearleads.benchmark.hkdf-info.v1");
  // An ML-KEM-1024 public key's length: the input most fingerprints hash.
  const publicKey = patternBytes(1568, 29, 11);

  checkKnownVectors();
  const core = createCoreServiceClient(transport);
  const largeHex = sha256Hex(large);
  crossCheck(
    core.sha256({ data: large }).hex === largeHex,
    "SHA-256 differs between @tearleads/crypto and @tearleads/core",
  );
  crossCheck(
    incrementalDigestHex(large) === largeHex,
    "incremental SHA-256 differs from the one-shot digest",
  );
  crossCheck(
    (await toFingerprint(publicKey)) === sha256Hex(publicKey),
    "fingerprint differs from the SHA-256 hex digest",
  );

  return [
    {
      id: "hash.sha256-32b",
      group: "SHA-256",
      label: "SHA-256 hex digest (32 B)",
      iterationsPerSample: 30000,
      activeBackend: "js",
      runActive: () => {
        sha256Hex(small);
      },
    },
    {
      id: "hash.sha256-64kb",
      group: "SHA-256",
      label: "SHA-256 hex digest (64 KB)",
      iterationsPerSample: 300,
      activeBackend: "js",
      runActive: () => {
        sha256Hex(large);
      },
    },
    {
      id: "hash.sha256-incremental-64kb",
      group: "SHA-256",
      label: "Incremental SHA-256 (64 KB in 4 KB chunks)",
      iterationsPerSample: 300,
      activeBackend: "js",
      runActive: () => {
        incrementalDigestHex(large);
      },
    },
    {
      id: "hash.fingerprint",
      group: "SHA-256",
      label: "Key fingerprint (1,568 B public key)",
      iterationsPerSample: 6000,
      activeBackend: "js",
      runActive: async () => {
        await toFingerprint(publicKey);
      },
    },
    {
      id: "hash.hmac-sha256",
      group: "HMAC-SHA256",
      label: "HMAC-SHA256 (32 B key, 1 KB message)",
      iterationsPerSample: 9000,
      activeBackend: "js",
      runActive: () => {
        hmacSha256(key, message);
      },
    },
    {
      id: "hash.hkdf-sha256",
      group: "HKDF-SHA256",
      label: "HKDF-SHA256 (32 B input, 64 B output)",
      iterationsPerSample: 12000,
      activeBackend: "js",
      runActive: () => {
        hkdfSha256(key, salt, info, 64);
      },
    },
  ];
}

/** Slice 1A: the `@noble/hashes` and WebCrypto digests behind `HashService`. */
export const hashSuite: BenchmarkSuite = {
  id: "hash",
  label: "Hashing and key derivation",
  prepare,
};
