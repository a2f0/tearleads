import { expect, test } from "bun:test";
import {
  expectVerificationError,
  signPolicyState,
} from "../principalPolicy/principalPolicyTestFixtures";
import { createPrincipalPolicyHistoryVerifier } from "./principalPolicyHistory";
import {
  expectPageAccepted,
  expectPageRefused,
  historyFixture,
  historyHead,
} from "./principalPolicyHistoryTestFixtures";
import { PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT } from "./principalPolicyHistoryTypes";

test("paged verification keeps requested entries, the checkpoint and exact head", async () => {
  const { scope, signer, first, second, third } = await historyFixture();
  const verifier = createPrincipalPolicyHistoryVerifier({
    ...scope,
    retainedReferences: [historyHead(first.state)],
    localCheckpoint: {
      ...scope,
      version: 2,
      stateHash: second.state.stateHash,
    },
  });
  await expectPageAccepted(verifier, [first.entry, second.entry], [signer]);
  expectVerificationError(
    verifier.finish(historyHead(third.state)),
    "missing_dependency",
  );
  await expectPageAccepted(verifier, [third.entry], [signer]);
  const result = verifier.finish(historyHead(third.state));
  if (!result.ok) throw result.error;
  expect(
    result.value.retainedEntries.map((entry) => entry.state.version),
  ).toEqual([1, 2, 3]);
  expect(result.value.currentEntry).toEqual({
    ...third.entry,
    projection: [...third.entry.projection],
    grants: [...third.entry.grants],
  });
  expect(result.value.checkpoint.stateHash).toBe(third.state.stateHash);
  expectVerificationError(
    verifier.finish({ ...historyHead(third.state), keyEpoch: 2 }),
    "missing_dependency",
  );
});

test("a forged final signature cannot publish any part of its page", async () => {
  const { create, signer, first, second, third } = await historyFixture();
  const verifier = create();
  await expectPageAccepted(verifier, [first.entry], [signer]);
  const forged = {
    ...third.entry,
    state: { ...third.state, signature: first.state.signature },
  };
  await expectPageRefused(
    verifier,
    "signature_mismatch",
    [second.entry, forged],
    [signer],
  );
  expect(verifier.finish(historyHead(first.state)).ok).toBe(true);
  expectVerificationError(
    verifier.finish(historyHead(second.state)),
    "missing_dependency",
  );
  await expectPageAccepted(verifier, [second.entry, third.entry], [signer]);
  expect(verifier.finish(historyHead(third.state)).ok).toBe(true);
});

test("page boundaries reject skipped, replayed, and forked predecessors", async () => {
  const { create, shared, signer, first, second, third } =
    await historyFixture();
  const verifier = create();
  await expectPageRefused(
    verifier,
    "stale_predecessor",
    [second.entry],
    [signer],
  );
  await expectPageAccepted(verifier, [first.entry], [signer]);
  for (const entry of [first.entry, third.entry])
    await expectPageRefused(verifier, "stale_predecessor", [entry], [signer]);
  const forked = await signPolicyState({
    ...shared,
    version: 2,
    prevStateHash: "a".repeat(64),
  });
  await expectPageRefused(
    verifier,
    "stale_predecessor",
    [forked.entry],
    [signer],
  );
  await expectPageAccepted(verifier, [second.entry], [signer]);
});

test("owned page bytes and returned snapshots cannot alter verified progress", async () => {
  const { create, signer, first, second } = await historyFixture();
  const verifier = create();
  const entry = structuredClone({ ...first.entry, state: { ...first.state } });
  const key = structuredClone(signer);
  const appending = verifier.append({
    entries: [entry],
    signerPublicKeys: [key],
  });
  entry.state.stateHash = "a".repeat(64);
  key.signingPublicKey.fill(0);
  await expectPageRefused(verifier, "invalid_shape", [first.entry], [signer]);
  expectVerificationError(
    verifier.finish(historyHead(first.state)),
    "invalid_shape",
  );
  expect((await appending).ok).toBe(true);
  const result = verifier.finish(historyHead(first.state));
  if (!result.ok) throw result.error;
  // Mutate the returned projection array through a mutable copy of its type.
  const projection = result.value.currentEntry.projection as {
    userId: string;
    role: "admin" | "member";
    identityBundleFingerprint: string;
  }[];
  projection.splice(0);
  await expectPageAccepted(verifier, [second.entry], [signer]);
});

test("per-page entry budgets reject overload without imposing a lifetime cutoff", async () => {
  const { create, signer, first } = await historyFixture();
  const verifier = create();
  for (const entries of [
    [],
    Array(PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT + 1).fill(first.entry),
  ])
    await expectPageRefused(verifier, "invalid_shape", entries, [signer]);
  await expectPageAccepted(verifier, [first.entry], [signer]);
});

test("paged verification preserves rollback checks against a newer checkpoint", async () => {
  const { scope, signer, first, second } = await historyFixture();
  const verifier = createPrincipalPolicyHistoryVerifier({
    ...scope,
    localCheckpoint: {
      ...scope,
      version: 3,
      stateHash: "a".repeat(64),
    },
  });
  await expectPageAccepted(verifier, [first.entry, second.entry], [signer]);
  expectVerificationError(
    verifier.finish(historyHead(second.state)),
    "rollback",
  );
});

test("a checkpoint conflict rejects the page immediately and permits the correct retry", async () => {
  const { scope, shared, signer, first, second, third } =
    await historyFixture();
  const alternate = await signPolicyState({
    ...shared,
    version: 2,
    prevStateHash: first.state.stateHash,
    signedAt: "2026-01-02T00:00:00.000Z",
  });
  const verifier = createPrincipalPolicyHistoryVerifier({
    ...scope,
    localCheckpoint: {
      ...scope,
      version: 2,
      stateHash: alternate.state.stateHash,
    },
  });
  await expectPageAccepted(verifier, [first.entry], [signer]);
  await expectPageRefused(
    verifier,
    "signature_mismatch",
    [
      {
        ...second.entry,
        state: { ...second.state, signature: first.state.signature },
      },
    ],
    [signer],
  );
  await expectPageRefused(
    verifier,
    "equivocation",
    [second.entry, third.entry],
    [signer],
  );
  await expectPageAccepted(verifier, [alternate.entry], [signer]);
  expect(verifier.finish(historyHead(alternate.state)).ok).toBe(true);
});

test("a local checkpoint cannot replace an omitted verified prefix", async () => {
  const { scope, signer, first, second } = await historyFixture();
  const verifier = createPrincipalPolicyHistoryVerifier({
    ...scope,
    localCheckpoint: {
      ...scope,
      version: 1,
      stateHash: first.state.stateHash,
    },
  });
  await expectPageRefused(
    verifier,
    "stale_predecessor",
    [second.entry],
    [signer],
  );
  await expectPageAccepted(verifier, [first.entry, second.entry], [signer]);
  expect(verifier.finish(historyHead(second.state)).ok).toBe(true);
});

test("a requested historical reference must match all authenticated head fields", async () => {
  const { scope, signer, first } = await historyFixture();
  const verifier = createPrincipalPolicyHistoryVerifier({
    ...scope,
    retainedReferences: [
      { ...historyHead(first.state), keyFingerprint: "a".repeat(64) },
    ],
  });
  await expectPageRefused(verifier, "hash_mismatch", [first.entry], [signer]);
  expectVerificationError(
    verifier.finish(historyHead(first.state)),
    "missing_dependency",
  );
});
