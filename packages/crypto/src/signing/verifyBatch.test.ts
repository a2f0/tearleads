import { afterEach, expect, mock, test } from "bun:test";
import * as fc from "fast-check";
import {
  ITEM_MUTATION_NAMES,
  ITEM_MUTATIONS,
  signedItems,
  watchCoreVerification,
} from "./signatureBatch.testFixtures";
import { verify } from "./verify";
import {
  MAX_SIGNATURE_BATCH_ITEMS,
  type SignatureVerificationInput,
  verifyBatch,
} from "./verifyBatch";

afterEach(() => {
  mock.restore();
});

const pool = signedItems(8, "verify-batch");

function sequential(items: readonly SignatureVerificationInput[]): boolean[] {
  return items.map((item) =>
    verify(item.signature, item.message, item.publicKey),
  );
}

function pooled(index: number): SignatureVerificationInput {
  const item = pool[index % pool.length];
  if (!item) throw new Error("Missing pooled signature");
  return item;
}

const itemArb = fc
  .record({
    index: fc.nat({ max: pool.length - 1 }),
    mutation: fc.option(fc.constantFrom(...ITEM_MUTATION_NAMES), {
      nil: undefined,
    }),
  })
  .map(({ index, mutation }) =>
    mutation ? ITEM_MUTATIONS[mutation](pooled(index)) : pooled(index),
  );

test("an empty batch is empty and never reaches the core", () => {
  const core = watchCoreVerification();
  expect(verifyBatch([])).toEqual([]);
  expect(core.counts()).toEqual({ single: 0, batch: 0, batched: [] });
});

test("every item is decided as verify decides it alone, in any mix and order", async () => {
  await fc.assert(
    fc.property(fc.array(itemArb, { maxLength: 40 }), (items) => {
      expect(verifyBatch(items)).toEqual(sequential(items));
    }),
    { numRuns: 30 },
  );
});

test("each single-item mutation fails that item only, at every position", () => {
  const valid = pool.slice(0, 4);
  for (const name of ITEM_MUTATION_NAMES) {
    for (const position of valid.keys()) {
      const items = valid.map((item, index) =>
        index === position ? ITEM_MUTATIONS[name](item) : item,
      );
      expect(verifyBatch(items)).toEqual(
        valid.map((_, index) => index !== position),
      );
    }
  }
});

test("well-formed items cross into the core together and malformed ones never do", () => {
  const core = watchCoreVerification();
  const items = [
    pooled(0),
    ITEM_MUTATIONS.truncatedSignature(pooled(1)),
    ITEM_MUTATIONS.signature(pooled(2)),
    ITEM_MUTATIONS.truncatedPublicKey(pooled(3)),
    pooled(4),
  ];
  expect(verifyBatch(items)).toEqual([true, false, false, false, true]);
  expect(core.counts()).toEqual({ single: 0, batch: 1, batched: [3] });
  // A batch of nothing but malformed items has nothing to ask the core.
  expect(verifyBatch([ITEM_MUTATIONS.truncatedSignature(pooled(0))])).toEqual([
    false,
  ]);
  expect(core.counts()).toEqual({ single: 0, batch: 1, batched: [3] });
});

test("one crossing carries at most the batch limit", () => {
  const core = watchCoreVerification();
  const items = Array.from({ length: MAX_SIGNATURE_BATCH_ITEMS + 3 }, (_, i) =>
    i === MAX_SIGNATURE_BATCH_ITEMS + 1
      ? ITEM_MUTATIONS.message(pooled(i))
      : pooled(i),
  );
  expect(verifyBatch(items)).toEqual(
    items.map((_, index) => index !== MAX_SIGNATURE_BATCH_ITEMS + 1),
  );
  expect(core.counts()).toEqual({
    single: 0,
    batch: 2,
    batched: [MAX_SIGNATURE_BATCH_ITEMS, 3],
  });
});

test("a batch the core cannot answer is decided item by item, hiding nothing", () => {
  const core = watchCoreVerification();
  core.answerBatches(() => {
    throw new Error("core batch unavailable");
  });
  const items = [pooled(0), ITEM_MUTATIONS.signature(pooled(1)), pooled(2)];
  expect(verifyBatch(items)).toEqual([true, false, true]);
  expect(core.counts().single).toBe(3);
});

test("a core answer that is not one result per item is trusted for none", () => {
  const core = watchCoreVerification();
  core.answerBatches(() => [true]);
  const items = [ITEM_MUTATIONS.signature(pooled(0)), pooled(1)];
  expect(verifyBatch(items)).toEqual([false, true]);
  expect(core.counts().single).toBe(2);
});
