import { bytesToHex } from "@tearleads/crypto";
import { sleepWithAbort, throwIfSeedAborted } from "./seedSession";

const utf8Encoder = new TextEncoder();

// Roster and organization membership writes settle as the read model catches up,
// which takes a few round trips.
const SETTLE_ATTEMPTS = 40;
const SETTLE_DELAY_MS = 250;

/**
 * Deterministic RFC 4122 UUID v4 derived from the signing key, namespace, and
 * key so repeated runs reach the exact same server folder/document IDs without
 * colliding with user-created objects.
 */
export async function deriveSeedUuid(
  signingPrivateKey: Uint8Array,
  namespace: string,
  key: string,
): Promise<string> {
  // WebCrypto rejects empty raw HMAC keys; RFC 2104 pads a 0-byte key to one
  // SHA-256 block of zero bytes, matching Rust's `hmac_sha256`.
  const keyBytes =
    signingPrivateKey.byteLength === 0
      ? new Uint8Array(64)
      : new Uint8Array(signingPrivateKey);
  let hmacKey: CryptoKey;
  try {
    hmacKey = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      { hash: "SHA-256", name: "HMAC" },
      false,
      ["sign"],
    );
  } finally {
    keyBytes.fill(0);
  }
  const mac = await crypto.subtle.sign(
    "HMAC",
    hmacKey,
    utf8Encoder.encode(`${namespace}/${key}`),
  );
  const bytes = new Uint8Array(mac, 0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytesToHex(bytes);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

/** Polls an asynchronous seed convergence step until it succeeds or exhausts attempts. */
export async function settleSeedStep(
  step: () => Promise<boolean>,
  failure: string,
  signal?: AbortSignal | undefined,
): Promise<void> {
  for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt += 1) {
    throwIfSeedAborted(signal);
    if (await step()) return;
    await sleepWithAbort(SETTLE_DELAY_MS, signal);
  }
  throw new Error(failure);
}
