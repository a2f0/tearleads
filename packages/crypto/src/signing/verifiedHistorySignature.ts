import { bytesToHex } from "../primitives/hex";
import { createIncrementalSha256 } from "../primitives/incrementalSha256";
import { verify } from "./verify";
import { type SignatureVerificationInput, verifyBatch } from "./verifyBatch";

export function signatureVerificationDigest(
  signature: Uint8Array,
  message: Uint8Array,
  publicKey: Uint8Array,
): Uint8Array {
  const hash = createIncrementalSha256();
  for (const bytes of [signature, message, publicKey]) {
    const length = new Uint8Array(8);
    new DataView(length.buffer).setBigUint64(0, BigInt(bytes.byteLength));
    hash.update(length);
    hash.update(bytes);
  }
  return hash.digest();
}

/**
 * Only signature mathematics is memoized. Authorization and checkpoints always
 * run. `verifySignatures`, when given, must decide every item as
 * `verifySignature` does; it only does the mathematics of several at once.
 */
export function createHistorySignatureVerifier(
  verifySignature = verify,
  capacity = 8192,
  verifySignatures?: (
    items: readonly SignatureVerificationInput[],
  ) => readonly boolean[],
) {
  const accepted = new Set<string>();
  const keyOf = (item: SignatureVerificationInput): string =>
    bytesToHex(
      signatureVerificationDigest(item.signature, item.message, item.publicKey),
    );
  const reuse = (key: string): boolean => {
    if (!accepted.delete(key)) return false;
    accepted.add(key);
    return true;
  };
  const remember = (key: string): void => {
    accepted.add(key);
    while (accepted.size > capacity) {
      const oldest = accepted.values().next().value;
      if (oldest === undefined) break;
      accepted.delete(oldest);
    }
  };
  const check = (
    signature: Uint8Array,
    message: Uint8Array,
    publicKey: Uint8Array,
  ): boolean => {
    const key = keyOf({ signature, message, publicKey });
    if (reuse(key)) return true;
    if (!verifySignature(signature, message, publicKey)) return false;
    remember(key);
    return true;
  };
  /** The batched mathematics for the items not already remembered, by key. */
  const decideUnremembered = (
    items: readonly SignatureVerificationInput[],
    keys: readonly string[],
  ): Map<string, boolean> => {
    const decided = new Map<string, boolean>();
    if (!verifySignatures) return decided;
    const unknown = new Map<string, SignatureVerificationInput>();
    items.forEach((item, index) => {
      const key = keys[index];
      if (key !== undefined && !accepted.has(key)) unknown.set(key, item);
    });
    if (unknown.size === 0) return decided;
    const valid = verifySignatures([...unknown.values()]);
    [...unknown.keys()].forEach((key, position) => {
      decided.set(key, valid[position] === true);
    });
    return decided;
  };
  /**
   * How many leading `items` verify. It decides, and remembers, exactly what
   * `check` on each item in order up to the first refusal would: nothing at or
   * past a refusal is remembered. Only the mathematics is done ahead, in one
   * batch, for the items not already remembered.
   */
  const acceptedPrefixLength = (
    items: readonly SignatureVerificationInput[],
  ): number => {
    const keys = items.map(keyOf);
    const decided = decideUnremembered(items, keys);
    for (const [index, item] of items.entries()) {
      const key = keys[index];
      if (key === undefined) return index;
      if (reuse(key)) continue;
      // An item remembered when the batch was chosen can be evicted by the
      // items ahead of it; it is then decided alone, as `check` would.
      const valid =
        decided.get(key) ??
        verifySignature(item.signature, item.message, item.publicKey);
      if (!valid) return index;
      remember(key);
    }
    return items.length;
  };
  return Object.assign(check, {
    acceptedPrefixLength,
    clear: () => accepted.clear(),
  });
}

export const verifyHistorySignature = createHistorySignatureVerifier(
  verify,
  8192,
  verifyBatch,
);
