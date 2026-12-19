import { bytesToHex, hmacSha256 } from "@tearleads/crypto";
import { sleepWithAbort, throwIfSeedAborted } from "./seedSession";

// Roster and organization membership writes settle as the read model catches up,
// which takes a few round trips.
const SETTLE_ATTEMPTS = 40;
const SETTLE_DELAY_MS = 250;

/**
 * Deterministic RFC 4122 UUID v4 derived from the signing key, namespace, and
 * key so repeated runs reach the exact same server folder/document IDs without
 * colliding with user-created objects.
 */
export function deriveSeedUuid(
  signingPrivateKey: Uint8Array,
  namespace: string,
  key: string,
): string {
  const bytes = hmacSha256(signingPrivateKey, `${namespace}/${key}`).subarray(
    0,
    16,
  );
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
