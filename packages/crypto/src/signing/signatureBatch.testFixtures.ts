import { spyOn } from "bun:test";
import { pqcClient } from "../primitives/pqcClient";
import { generateSigningSeedAndKeyPair } from "./generateKeyPair";
import { sign } from "./sign";
import type { SignatureVerificationInput } from "./verifyBatch";

/** `count` valid signatures over distinct messages, from two signers in turn. */
export function signedItems(
  count: number,
  label: string = crypto.randomUUID(),
): SignatureVerificationInput[] {
  const signers = [
    generateSigningSeedAndKeyPair(),
    generateSigningSeedAndKeyPair(),
  ];
  return Array.from({ length: count }, (_, index) => {
    const signer = signers[index % signers.length];
    if (!signer) throw new Error("Missing signer");
    const message = new TextEncoder().encode(`${label} entry ${index}`);
    return {
      signature: sign(message, signer.signingPrivateKey),
      message,
      publicKey: signer.signingPublicKey,
    };
  });
}

function flipFirstBit(bytes: Uint8Array): Uint8Array {
  const flipped = bytes.slice();
  flipped[0] = (flipped[0] ?? 0) ^ 1;
  return flipped;
}

const strangerPublicKey = generateSigningSeedAndKeyPair().signingPublicKey;

/** Every way one item can stop verifying while the others are untouched. */
export const ITEM_MUTATIONS = {
  signature: (item) => ({ ...item, signature: flipFirstBit(item.signature) }),
  message: (item) => ({ ...item, message: flipFirstBit(item.message) }),
  publicKey: (item) => ({ ...item, publicKey: strangerPublicKey }),
  truncatedSignature: (item) => ({
    ...item,
    signature: item.signature.slice(0, -1),
  }),
  truncatedPublicKey: (item) => ({
    ...item,
    publicKey: item.publicKey.slice(0, -1),
  }),
} satisfies Record<
  string,
  (item: SignatureVerificationInput) => SignatureVerificationInput
>;

type ItemMutation = keyof typeof ITEM_MUTATIONS;

export const ITEM_MUTATION_NAMES: readonly ItemMutation[] = [
  "signature",
  "message",
  "publicKey",
  "truncatedSignature",
  "truncatedPublicKey",
];

interface CoreVerificationWatch {
  /** Answers every batch call with `answer()` instead of asking the core. */
  readonly answerBatches: (answer: () => boolean[]) => void;
  /** Calls so far, and how many items each batch call carried. */
  readonly counts: () => {
    readonly single: number;
    readonly batch: number;
    readonly batched: number[];
  };
}

/**
 * Counts crossings into the core: one per `mlDsa87Verify` call and one per
 * `mlDsa87VerifyBatch` call. Restore with `mock.restore()`.
 */
export function watchCoreVerification(): CoreVerificationWatch {
  const single = spyOn(pqcClient, "mlDsa87Verify");
  const batch = spyOn(pqcClient, "mlDsa87VerifyBatch");
  return {
    answerBatches: (answer) => {
      batch.mockImplementation(() => {
        const results = answer();
        return {
          $typeName: "tearleads.core.v1.MlDsa87VerifyBatchResponse",
          allValid: results.every(Boolean),
          results,
        };
      });
    },
    counts: () => ({
      single: single.mock.calls.length,
      batch: batch.mock.calls.length,
      batched: batch.mock.calls.map(([request]) => request?.items?.length ?? 0),
    }),
  };
}
