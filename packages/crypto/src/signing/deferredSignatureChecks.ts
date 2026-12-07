import {
  MAX_SIGNATURE_BATCH_ITEMS,
  type SignatureVerificationInput,
} from "./verifyBatch";

/**
 * A signature check, and optionally its batched form: how many leading items
 * verify, decided and remembered as the check on each in order would.
 */
export interface DeferrableSignatureCheck {
  (signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean;
  readonly acceptedPrefixLength?: (
    items: readonly SignatureVerificationInput[],
  ) => number;
}

function everySignatureVerifies(
  check: DeferrableSignatureCheck,
  items: readonly SignatureVerificationInput[],
): boolean {
  if (check.acceptedPrefixLength) {
    return check.acceptedPrefixLength(items) === items.length;
  }
  return items.every((item) =>
    check(item.signature, item.message, item.publicKey),
  );
}

/**
 * Holds back the signatures a verifier would check one at a time, so their
 * mathematics crosses into the core together. The verifier keeps its order of
 * refusal by settling before it reports anything else: a held signature is
 * always older than whatever the verifier has reached since, so a refused one
 * is what the one-at-a-time verifier would have reported first.
 *
 * At most `MAX_SIGNATURE_BATCH_ITEMS` are held, so a refused signature is
 * found at most that many items late however long the input is. A refusal is
 * final: nothing held after it is verified, and every later answer is false.
 */
export function createDeferredSignatureChecks(check: DeferrableSignatureCheck) {
  let held: SignatureVerificationInput[] = [];
  let refused = false;
  /** Checks what is held. False if anything held so far was refused. */
  const settle = (): boolean => {
    const items = held;
    held = [];
    refused ||= items.length > 0 && !everySignatureVerifies(check, items);
    return !refused;
  };
  /**
   * Holds a copy of `item`, so bytes the caller has already bound (hashed,
   * fingerprinted) are the bytes verified whatever happens to the originals.
   * False once a held signature is known to be refused.
   */
  const hold = (item: SignatureVerificationInput): boolean => {
    if (refused) return false;
    held.push({
      signature: item.signature.slice(),
      message: item.message.slice(),
      publicKey: item.publicKey.slice(),
    });
    return held.length < MAX_SIGNATURE_BATCH_ITEMS || settle();
  };
  return { hold, settle };
}
