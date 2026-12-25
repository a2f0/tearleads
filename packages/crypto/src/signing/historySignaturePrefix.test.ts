import { afterEach, expect, mock, test } from "bun:test";
import * as fc from "fast-check";
import { createDeferredSignatureChecks } from "./deferredSignatureChecks";
import {
  ITEM_MUTATION_NAMES,
  ITEM_MUTATIONS,
  signedItems,
  watchCoreVerification,
} from "./signatureBatch.testFixtures";
import { createHistorySignatureVerifier } from "./verifiedHistorySignature";
import { verify } from "./verify";
import {
  MAX_SIGNATURE_BATCH_ITEMS,
  type SignatureVerificationInput,
  verifyBatch,
} from "./verifyBatch";

afterEach(() => {
  mock.restore();
});

const pool = signedItems(6, "history-prefix");

function pooled(index: number): SignatureVerificationInput {
  const item = pool[index % pool.length];
  if (!item) throw new Error("Missing pooled signature");
  return item;
}

/** A verifier that counts the signatures it decides one at a time. */
function counted(capacity: number, batched: boolean) {
  let calls = 0;
  const check = createHistorySignatureVerifier(
    (...args) => {
      calls += 1;
      return verify(...args);
    },
    capacity,
    batched ? verifyBatch : undefined,
  );
  return { check, calls: () => calls };
}

/** What checking each item in order, stopping at the first refusal, decides. */
function oneAtATime(
  check: ReturnType<typeof createHistorySignatureVerifier>,
  items: readonly SignatureVerificationInput[],
): number {
  const refused = items.findIndex(
    (item) => !check(item.signature, item.message, item.publicKey),
  );
  return refused === -1 ? items.length : refused;
}

/** Which probes are remembered, read the same way from either verifier. */
function remembered(
  verifier: ReturnType<typeof counted>,
  probes: readonly SignatureVerificationInput[],
): boolean[] {
  return probes.map((probe) => {
    const before = verifier.calls();
    verifier.check(probe.signature, probe.message, probe.publicKey);
    return verifier.calls() === before;
  });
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

test("a batched prefix decides and remembers what one-at-a-time checks do, through evictions and refusals", async () => {
  await fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 5 }),
      fc.array(fc.array(itemArb, { maxLength: 7 }), {
        minLength: 1,
        maxLength: 4,
      }),
      (capacity, runs) => {
        const batched = counted(capacity, true);
        const sequential = counted(capacity, false);
        for (const items of runs) {
          expect(batched.check.acceptedPrefixLength(items)).toBe(
            oneAtATime(sequential.check, items),
          );
        }
        expect(remembered(batched, pool)).toEqual(remembered(sequential, pool));
      },
    ),
    { numRuns: 60 },
  );
});

test("nothing at or past a refusal is remembered", () => {
  for (const name of ITEM_MUTATION_NAMES) {
    const verifier = counted(8192, true);
    const items = [pooled(0), ITEM_MUTATIONS[name](pooled(1)), pooled(2)];
    expect(verifier.check.acceptedPrefixLength(items)).toBe(1);
    // The valid signature after the refusal was never reached one at a time,
    // so it is decided afresh; the one before it is remembered.
    expect(remembered(verifier, [pooled(0), pooled(2)])).toEqual([true, false]);
  }
});

test("only signatures not already remembered cross into the core, once each, together", () => {
  const core = watchCoreVerification();
  const check = createHistorySignatureVerifier(verify, 8192, verifyBatch);
  const first = pool.slice(0, 3);
  expect(check.acceptedPrefixLength(first)).toBe(3);
  expect(core.counts()).toEqual({ single: 0, batch: 1, batched: [3] });
  expect(check.acceptedPrefixLength(first)).toBe(3);
  expect(core.counts()).toEqual({ single: 0, batch: 1, batched: [3] });
  // Two new signatures, one of them twice, behind the remembered three.
  expect(
    check.acceptedPrefixLength([...first, pooled(3), pooled(4), pooled(3)]),
  ).toBe(6);
  expect(core.counts()).toEqual({ single: 0, batch: 2, batched: [3, 2] });
  expect(check.acceptedPrefixLength([])).toBe(0);
  expect(core.counts().batch).toBe(2);
});

test("a remembered signature evicted by the items ahead of it is decided again", () => {
  const verifier = counted(2, true);
  expect(verifier.check.acceptedPrefixLength([pooled(0), pooled(1)])).toBe(2);
  // pooled(0) is remembered when the batch is chosen, and gone by its turn.
  expect(
    verifier.check.acceptedPrefixLength([pooled(2), pooled(3), pooled(0)]),
  ).toBe(3);
  expect(verifier.calls()).toBe(1);
  const refused = counted(2, true);
  expect(refused.check.acceptedPrefixLength([pooled(0), pooled(1)])).toBe(2);
  expect(
    refused.check.acceptedPrefixLength([
      pooled(2),
      ITEM_MUTATIONS.message(pooled(3)),
      pooled(0),
    ]),
  ).toBe(1);
  expect(refused.calls()).toBe(0);
});

test("held signatures settle at the batch limit and stop at the first refusal", () => {
  const checked: SignatureVerificationInput[] = [];
  const refusedMessage = ITEM_MUTATIONS.message(pooled(1)).message;
  const held = createDeferredSignatureChecks(
    (signature, message, publicKey) => {
      checked.push({ signature, message, publicKey });
      return verify(signature, message, publicKey);
    },
  );
  for (let index = 1; index < MAX_SIGNATURE_BATCH_ITEMS; index += 1) {
    expect(held.hold(pooled(0))).toBe(true);
  }
  expect(checked).toHaveLength(0);
  expect(held.hold(pooled(0))).toBe(true);
  expect(checked).toHaveLength(MAX_SIGNATURE_BATCH_ITEMS);
  expect(held.settle()).toBe(true);
  expect(checked).toHaveLength(MAX_SIGNATURE_BATCH_ITEMS);

  checked.length = 0;
  held.hold(pooled(0));
  held.hold({ ...pooled(1), message: refusedMessage });
  held.hold(pooled(2));
  expect(held.settle()).toBe(false);
  expect(checked.map((item) => item.message)).toEqual([
    pooled(0).message,
    refusedMessage,
  ]);
  // A refusal is final: what is held after it is never verified.
  expect(held.hold(pooled(3))).toBe(false);
  expect(held.settle()).toBe(false);
  expect(checked).toHaveLength(2);
});

test("a held signature is verified as it was when held", () => {
  const held = createDeferredSignatureChecks(verify);
  const forged = ITEM_MUTATIONS.signature(pooled(0));
  const item = {
    signature: forged.signature.slice(),
    message: forged.message.slice(),
    publicKey: forged.publicKey.slice(),
  };
  expect(held.hold(item)).toBe(true);
  // The bytes become a valid signature only after they were held.
  item.signature.set(pooled(0).signature);
  expect(verify(item.signature, item.message, item.publicKey)).toBe(true);
  expect(held.settle()).toBe(false);
});
