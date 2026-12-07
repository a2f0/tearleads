import { bytesToHex } from "../primitives/hex";
import { createIncrementalSha256 } from "../primitives/incrementalSha256";
import {
  createDeferredSignatureChecks,
  type DeferrableSignatureCheck,
} from "./deferredSignatureChecks";
import {
  signatureVerificationDigest,
  verifyHistorySignature,
} from "./verifiedHistorySignature";
import type { SignatureVerificationInput } from "./verifyBatch";

const DOMAIN = new TextEncoder().encode("tearleads.signature-history.v1");

function remember(accepted: Set<string>, key: string, capacity: number): void {
  accepted.delete(key);
  accepted.add(key);
  while (accepted.size > capacity) {
    const oldest = accepted.values().next().value;
    if (oldest === undefined) break;
    accepted.delete(oldest);
  }
}

interface SignatureTranscript {
  /** One digest per entry, in order. */
  readonly digests: readonly string[];
  /** The digest of the whole ordered transcript. */
  readonly key: string;
  /** How many leading entries a remembered transcript already covers. */
  readonly verifiedThrough: number;
}

type SignatureSource = () => AsyncIterable<SignatureVerificationInput>;

async function readTranscript(
  entries: SignatureSource,
  accepted: Set<string>,
): Promise<SignatureTranscript> {
  const digests: string[] = [];
  let prefix = DOMAIN;
  let verifiedThrough = 0;
  for await (const entry of entries()) {
    const digest = signatureVerificationDigest(
      entry.signature,
      entry.message,
      entry.publicKey,
    );
    digests.push(bytesToHex(digest));
    const hash = createIncrementalSha256();
    hash.update(prefix);
    hash.update(digest);
    prefix = hash.digest();
    const key = bytesToHex(prefix);
    if (accepted.delete(key)) {
      accepted.add(key);
      verifiedThrough = digests.length;
    }
  }
  return { digests, key: bytesToHex(prefix), verifiedThrough };
}

/**
 * A provider changing its input between passes must never make a cached
 * prefix cover different bytes, nor add/remove an unchecked signature.
 * Unchecked signatures are held and verified together; every way out settles
 * them first, so the signatures remembered are the ones that verified ahead
 * of the first refusal, as they are when each is verified as it is read.
 */
async function sourceStillVerifies(
  entries: SignatureSource,
  { digests, verifiedThrough }: SignatureTranscript,
  verifySignature: DeferrableSignatureCheck,
): Promise<boolean> {
  const unchecked = createDeferredSignatureChecks(verifySignature);
  let index = 0;
  try {
    for await (const entry of entries()) {
      // Each field is read once: what is hashed here is what is held.
      const read = {
        signature: entry.signature,
        message: entry.message,
        publicKey: entry.publicKey,
      };
      const current = signatureVerificationDigest(
        read.signature,
        read.message,
        read.publicKey,
      );
      if (digests[index] !== bytesToHex(current)) {
        unchecked.settle();
        return false;
      }
      if (index >= verifiedThrough && !unchecked.hold(read)) return false;
      index += 1;
    }
  } catch (error) {
    if (!unchecked.settle()) return false;
    throw error;
  }
  return unchecked.settle() && index === digests.length;
}

/**
 * Retain only digests of locally verified signature transcripts. Re-hash every
 * supplied byte before reusing a prefix; no authorization or server head is
 * cached. This avoids LRU scan thrashing when one history exceeds the per-entry
 * signature cache. The two passes retain only one digest per input, not proofs.
 */
export function createSignatureHistoryVerifier(
  verifySignature: DeferrableSignatureCheck = verifyHistorySignature,
  capacity = 128,
) {
  const accepted = new Set<string>();
  const check = async (entries: SignatureSource): Promise<boolean> => {
    const transcript = await readTranscript(entries, accepted);
    if (!(await sourceStillVerifies(entries, transcript, verifySignature))) {
      return false;
    }
    remember(accepted, transcript.key, capacity);
    return true;
  };
  return Object.assign(check, { clear: () => accepted.clear() });
}
