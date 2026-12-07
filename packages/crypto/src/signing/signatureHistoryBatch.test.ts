import { afterEach, expect, mock, test } from "bun:test";
import {
  ITEM_MUTATION_NAMES,
  ITEM_MUTATIONS,
  signedItems,
  watchCoreVerification,
} from "./signatureBatch.testFixtures";
import { createHistorySignatureVerifier } from "./verifiedHistorySignature";
import { createSignatureHistoryVerifier } from "./verifiedSignatureHistory";
import { verify } from "./verify";
import {
  MAX_SIGNATURE_BATCH_ITEMS,
  type SignatureVerificationInput,
  verifyBatch,
} from "./verifyBatch";

afterEach(() => {
  mock.restore();
});

type Entries = readonly SignatureVerificationInput[];

function stream(entries: Entries) {
  return async function* () {
    yield* entries;
  };
}

/** A history verifier over batched mathematics, counting one-at-a-time calls. */
function batchedHistory() {
  let calls = 0;
  const individual = createHistorySignatureVerifier(
    (...args) => {
      calls += 1;
      return verify(...args);
    },
    8192,
    verifyBatch,
  );
  return {
    check: createSignatureHistoryVerifier(individual),
    individual,
    calls: () => calls,
  };
}

/** The verifier as it was: each unchecked signature decided as it is read. */
function oneAtATimeHistory() {
  return createSignatureHistoryVerifier((...args) => verify(...args));
}

function replaced(entries: Entries, position: number, entry: Entries[number]) {
  return entries.map((current, index) =>
    index === position ? entry : current,
  );
}

test("a new history crosses into the core once per batch, and an extension once for what is new", async () => {
  const entries = signedItems(MAX_SIGNATURE_BATCH_ITEMS + 13);
  const core = watchCoreVerification();
  const history = batchedHistory();
  const known = entries.slice(0, MAX_SIGNATURE_BATCH_ITEMS + 8);
  expect(await history.check(stream(known))).toBe(true);
  expect(core.counts()).toEqual({
    single: 0,
    batch: 2,
    batched: [MAX_SIGNATURE_BATCH_ITEMS, 8],
  });
  expect(await history.check(stream(known))).toBe(true);
  expect(core.counts().batch).toBe(2);
  expect(await history.check(stream(entries))).toBe(true);
  expect(core.counts()).toEqual({
    single: 0,
    batch: 3,
    batched: [MAX_SIGNATURE_BATCH_ITEMS, 8, 5],
  });
  expect(history.calls()).toBe(0);
});

test("batched and one-at-a-time histories agree on a valid history and every single-entry mutation", async () => {
  const entries = signedItems(5);
  const [first, second] = entries;
  if (!first || !second) throw new Error("Missing entry");
  const mutated: Entries[] = [
    [second, first, ...entries.slice(2)],
    entries.slice(0, -1),
    entries.slice(1),
    [...entries, first],
  ];
  for (const name of ITEM_MUTATION_NAMES) {
    for (const [position, entry] of entries.entries()) {
      mutated.push(replaced(entries, position, ITEM_MUTATIONS[name](entry)));
    }
  }
  // A reordered or shortened history of valid signatures is a valid history
  // of other entries: this layer answers for signatures, not for their order.
  const stillValid = new Set(mutated.slice(0, 4));
  for (const warmed of [false, true]) {
    for (const candidate of [entries, ...mutated]) {
      const batched = batchedHistory();
      const sequential = oneAtATimeHistory();
      if (warmed) {
        expect(await batched.check(stream(entries))).toBe(true);
        expect(await sequential(stream(entries))).toBe(true);
      }
      const expected = candidate === entries || stillValid.has(candidate);
      expect(await sequential(stream(candidate))).toBe(expected);
      expect(await batched.check(stream(candidate))).toBe(expected);
      // A refusal is never remembered as a history.
      expect(await batched.check(stream(candidate))).toBe(expected);
    }
  }
});

test("a refused entry leaves remembered exactly the signatures read before it", async () => {
  const entries = signedItems(6);
  for (const [position, entry] of entries.entries()) {
    const history = batchedHistory();
    const forged = replaced(entries, position, ITEM_MUTATIONS.signature(entry));
    expect(await history.check(stream(forged))).toBe(false);
    const rememberedBefore = entries.map((probe) => {
      const before = history.calls();
      history.individual(probe.signature, probe.message, probe.publicKey);
      return history.calls() === before;
    });
    expect(rememberedBefore).toEqual(
      entries.map((_, index) => index < position),
    );
  }
});

test("bytes changed after they were hashed are not the bytes verified", async () => {
  const entries = signedItems(3);
  const [target] = entries;
  if (!target) throw new Error("Missing entry");
  const forgedSignature = ITEM_MUTATIONS.signature(target).signature;
  const forged = replaced(entries, 0, {
    ...target,
    signature: forgedSignature,
  });
  const history = batchedHistory();
  // The provider serves the forged bytes to both passes, then rewrites the
  // array it handed over into a valid signature before the batch is verified.
  let pass = 0;
  const check = await history.check(async function* () {
    pass += 1;
    const served = forgedSignature.slice();
    yield { ...target, signature: served };
    if (pass === 2) served.set(target.signature);
    yield* entries.slice(1);
  });
  expect(check).toBe(false);
  expect(await history.check(stream(forged))).toBe(false);
});

test("a provider failing after a refused signature is still a refusal, as it was one at a time", async () => {
  const entries = signedItems(4);
  const [first, second] = entries;
  if (!first || !second) throw new Error("Missing entry");
  const failure = new Error("provider failed");
  const failingAfter = (served: Entries) => {
    let pass = 0;
    return async function* () {
      pass += 1;
      yield* served;
      if (pass === 2) throw failure;
    };
  };
  const forged = [first, ITEM_MUTATIONS.signature(second)];
  for (const check of [batchedHistory().check, oneAtATimeHistory()]) {
    expect(await check(failingAfter(forged))).toBe(false);
  }
  // With nothing refused, the provider's failure is what the caller sees, and
  // the signatures read before it are remembered.
  const history = batchedHistory();
  const thrown = await history.check(failingAfter([first, second])).then(
    () => null,
    (error: unknown) => error,
  );
  expect(thrown).toBe(failure);
  expect(history.calls()).toBe(0);
  history.individual(first.signature, first.message, first.publicKey);
  history.individual(second.signature, second.message, second.publicKey);
  expect(history.calls()).toBe(0);
});

test("a refusal in any batch of a long history refuses the history", async () => {
  const entries = signedItems(MAX_SIGNATURE_BATCH_ITEMS + 5);
  for (const position of [
    0,
    3,
    MAX_SIGNATURE_BATCH_ITEMS - 1,
    MAX_SIGNATURE_BATCH_ITEMS,
    MAX_SIGNATURE_BATCH_ITEMS + 4,
  ]) {
    const entry = entries[position];
    if (!entry) throw new Error("Missing entry");
    const forged = replaced(entries, position, ITEM_MUTATIONS.message(entry));
    const history = batchedHistory();
    expect(await history.check(stream(forged))).toBe(false);
    expect(await history.check(stream(forged))).toBe(false);
    expect(await oneAtATimeHistory()(stream(forged))).toBe(false);
  }
});

test("an entry changed between passes leaves remembered the signatures read before it", async () => {
  const entries = signedItems(5);
  const changedAt = 3;
  const original = entries[changedAt];
  if (!original) throw new Error("Missing entry");
  const history = batchedHistory();
  let pass = 0;
  expect(
    await history.check(async function* () {
      pass += 1;
      yield* pass === 1
        ? entries
        : replaced(entries, changedAt, ITEM_MUTATIONS.message(original));
    }),
  ).toBe(false);
  const remembered = entries.map((probe) => {
    const before = history.calls();
    history.individual(probe.signature, probe.message, probe.publicKey);
    return history.calls() === before;
  });
  expect(remembered).toEqual(entries.map((_, index) => index < changedAt));
});

test("a source that stops short on the second pass cannot have its unread tail remembered", async () => {
  const entries = signedItems(5);
  const last = entries.at(-1);
  if (!last) throw new Error("Missing entry");
  const forged = replaced(entries, 4, ITEM_MUTATIONS.signature(last));
  for (const check of [batchedHistory().check, oneAtATimeHistory()]) {
    let pass = 0;
    expect(
      await check(async function* () {
        pass += 1;
        yield* pass === 1 ? forged : forged.slice(0, -1);
      }),
    ).toBe(false);
    expect(await check(stream(forged))).toBe(false);
  }
});

test("a source is not read past the batch in which a refusal is found", async () => {
  const entries = signedItems(MAX_SIGNATURE_BATCH_ITEMS + 5);
  const [first] = entries;
  if (!first) throw new Error("Missing entry");
  const forged = replaced(entries, 0, ITEM_MUTATIONS.signature(first));
  let pass = 0;
  let readOnSecondPass = 0;
  expect(
    await batchedHistory().check(async function* () {
      pass += 1;
      for (const entry of forged) {
        if (pass === 2) readOnSecondPass += 1;
        yield entry;
      }
    }),
  ).toBe(false);
  expect(readOnSecondPass).toBe(MAX_SIGNATURE_BATCH_ITEMS);
});

test("an entry that reads differently each time is verified as it was hashed", async () => {
  const entries = signedItems(3);
  const [target] = entries;
  if (!target) throw new Error("Missing entry");
  const forgedSignature = ITEM_MUTATIONS.signature(target).signature;
  const forged = replaced(entries, 0, {
    ...target,
    signature: forgedSignature,
  });
  for (const check of [batchedHistory().check, oneAtATimeHistory()]) {
    // Forged when each pass hashes it, valid to any read after those two.
    let reads = 0;
    const shifting = {
      message: target.message,
      publicKey: target.publicKey,
      get signature() {
        reads += 1;
        return reads > 2 ? target.signature : forgedSignature;
      },
    };
    expect(await check(stream([shifting, ...entries.slice(1)]))).toBe(false);
    expect(await check(stream(forged))).toBe(false);
  }
});
