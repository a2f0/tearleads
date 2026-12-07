import { pqcClient } from "../primitives/pqcClient";
import {
  ML_DSA87_PUBLIC_KEY_BYTES,
  ML_DSA87_SIGNATURE_BYTES,
} from "./generateKeyPair";
import { verify } from "./verify";

export interface SignatureVerificationInput {
  readonly signature: Uint8Array;
  readonly message: Uint8Array;
  readonly publicKey: Uint8Array;
}

/**
 * The most signatures one call into the core carries, and the most a verifier
 * may hold back before checking them: a chain of any length costs bounded
 * memory, and a refused signature is found at most this many items late.
 */
export const MAX_SIGNATURE_BATCH_ITEMS = 32;

function hasSignatureLengths(item: SignatureVerificationInput): boolean {
  return (
    item.signature.length === ML_DSA87_SIGNATURE_BYTES &&
    item.publicKey.length === ML_DSA87_PUBLIC_KEY_BYTES
  );
}

function verifyChunk(
  chunk: readonly SignatureVerificationInput[],
): readonly boolean[] {
  try {
    const { results } = pqcClient.mlDsa87VerifyBatch({
      items: chunk.map(({ signature, message, publicKey }) => ({
        signature,
        message,
        publicKey,
      })),
    });
    if (results.length === chunk.length) return results;
  } catch {
    // Decided below.
  }
  // An answer that is missing, or is not one result per item, says nothing
  // about any item, so each is decided alone.
  return chunk.map((item) =>
    verify(item.signature, item.message, item.publicKey),
  );
}

/**
 * Verifies ML-DSA-87 signatures with one call into the core per
 * `MAX_SIGNATURE_BATCH_ITEMS` items instead of one per signature. Each result
 * is exactly what `verify` returns for that item alone: a wrong length or a
 * refused signature is `false` for that item only, and nothing throws.
 */
export function verifyBatch(
  items: readonly SignatureVerificationInput[],
): boolean[] {
  const results = items.map(() => false);
  const wellFormed: { index: number; item: SignatureVerificationInput }[] = [];
  items.forEach((item, index) => {
    if (hasSignatureLengths(item)) wellFormed.push({ index, item });
  });
  for (
    let start = 0;
    start < wellFormed.length;
    start += MAX_SIGNATURE_BATCH_ITEMS
  ) {
    const chunk = wellFormed.slice(start, start + MAX_SIGNATURE_BATCH_ITEMS);
    const valid = verifyChunk(chunk.map(({ item }) => item));
    chunk.forEach(({ index }, position) => {
      results[index] = valid[position] === true;
    });
  }
  return results;
}
