import { expect, test } from "bun:test";
import {
  type DatabaseSession,
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import {
  principalHistoryIndexNodes,
  principalHistoryProgress,
  principalMembershipProjection,
  principalStates,
} from "@tearleads/api-shared/schema";
import type { ReferencedPrincipalHead } from "@tearleads/crypto";
import { createPolicySigner } from "@tearleads/crypto/principal-policy-test-fixtures";
import { and, eq, sql } from "drizzle-orm";
import { principalHistoryPreparationFixture } from "../../../../test/helpers/principals/principalHistoryPreparation";
import { loadPrincipalPolicySelections } from "../reads/principalPolicySelections";
import {
  preparePrincipalHistory,
  principalHistoryPreparationBudget,
} from "./preparePrincipalHistory";
import { withBoundedPrincipalHistory } from "./principalHistoryExecution";
import { principalHistoryHead } from "./principalHistoryRecords";

/** Groups with three versions each, all signed by one user. */
async function groupHistories(count: number, prepared = true) {
  const signer = await createPolicySigner(crypto.randomUUID());
  const groups: ReferencedPrincipalHead[][] = [];
  for (let index = 0; index < count; index++) {
    const { entries, head } = await principalHistoryPreparationFixture({
      signer,
      versions: 3,
    });
    if (prepared)
      await preparePrincipalHistory(db, {
        head,
        budget: principalHistoryPreparationBudget(),
      });
    groups.push(entries.map(({ state }) => principalHistoryHead(state)));
  }
  return groups;
}

async function outcome(
  executor: DatabaseSession,
  references: readonly ReferencedPrincipalHead[],
) {
  try {
    return {
      policies: await loadPrincipalPolicySelections(executor, references),
    };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { name: error.name, message: error.message };
  }
}

/** The outcome of batched reads, checked against each history read alone. */
async function batchedOutcome(references: readonly ReferencedPrincipalHead[]) {
  const batched = await db.transaction((tx) => outcome(tx, references));
  // The root executor never prefetches.
  expect(batched).toEqual(await outcome(db, references));
  return batched;
}

function principal(group: readonly ReferencedPrincipalHead[], version: number) {
  const reference = group[version - 1];
  if (!reference) throw new Error("Missing fixture version");
  return reference;
}

function storedVersion({ principalId, version }: ReferencedPrincipalHead) {
  return and(
    eq(principalStates.principalId, principalId),
    eq(principalStates.version, version),
  );
}

test("one transaction reads every cited history in the same number of statements", async () => {
  const groups = await groupHistories(8);
  const statements = async (references: readonly ReferencedPrincipalHead[]) => {
    const counter = { statements: 0 };
    await db.transaction((tx) =>
      withDatabaseStatementCounter(counter, () =>
        loadPrincipalPolicySelections(tx, references),
      ),
    );
    return counter.statements;
  };
  // Hints, entries, the signer, and two levels of a three-version index. The
  // head alone also needs its inclusion proof.
  for (const versions of [[3], [1, 3], [1, 2, 3]])
    for (const count of [1, 8])
      expect(
        await statements(
          groups
            .slice(0, count)
            .flatMap((group) => versions.map((v) => principal(group, v))),
        ),
      ).toBeLessThanOrEqual(5);
});

test("a batched history cited beyond one proof batch is verified in each", async () => {
  const { entries, head } = await principalHistoryPreparationFixture({
    versions: 129,
  });
  const references = entries.map(({ state }) => principalHistoryHead(state));
  while (
    !(
      await preparePrincipalHistory(db, {
        head,
        budget: principalHistoryPreparationBudget(),
      })
    ).complete
  );
  const { policies } = await batchedOutcome(references);
  expect(policies?.map(({ version }) => version)).toEqual([129, 129]);
});

test("batched histories give the same policies in citation order", async () => {
  const [a, b, c] = await groupHistories(3);
  if (!a || !b || !c) throw new Error("Missing groups");
  const { policies } = await batchedOutcome([
    principal(b, 1),
    principal(a, 3),
    principal(c, 3),
    principal(b, 3),
    principal(c, 1),
  ]);
  expect(
    policies?.map((policy) => [
      policy.principalId,
      policy.version,
      policy.retainedHistory.map(({ state }) => state.version),
    ]),
  ).toEqual([
    [principal(b, 1).principalId, 3, [1, 3]],
    [principal(a, 1).principalId, 3, [3]],
    [principal(c, 1).principalId, 3, [1, 3]],
  ]);
});

test("the first unusable history in citation order names the failure", async () => {
  const [good, missing, forged, unsigned, malformed] = await groupHistories(5);
  if (!good || !missing || !forged || !unsigned || !malformed)
    throw new Error("Missing groups");
  await db.delete(principalStates).where(storedVersion(principal(missing, 2)));
  await db
    .update(principalMembershipProjection)
    .set({ role: "member" })
    .where(
      eq(
        principalMembershipProjection.stateHash,
        principal(forged, 3).stateHash,
      ),
    );
  await db
    .update(principalStates)
    .set({ signature: principal(good, 1).stateHash })
    .where(storedVersion(principal(unsigned, 1)));
  await db
    .update(principalStates)
    .set({ containerGrants: sql`'{"not":"a list"}'::jsonb` })
    .where(storedVersion(principal(malformed, 3)));
  const failures = {
    missing: "principal history entry is missing",
    forged: "projection root does not match projection",
    unsigned: "proof root does not match",
    stale: "Principal policy state is stale",
  };
  const cases: [ReferencedPrincipalHead[], string][] = [
    [[...missing, ...forged, ...unsigned], failures.missing],
    [[...forged, ...unsigned, ...missing], failures.forged],
    [[...unsigned, ...missing, ...forged], failures.unsigned],
    // What a batch cannot read or parse fails in its own turn.
    [[...missing, ...malformed], failures.missing],
    [
      [...missing, { ...principal(good, 3), principalId: "not-a-uuid" }],
      failures.missing,
    ],
    [
      [...missing, { ...principal(unsigned, 3), version: 3.5 }],
      failures.missing,
    ],
    [
      [...missing, { ...principal(unsigned, 3), version: Number.NaN }],
      failures.missing,
    ],
    [
      [{ ...principal(good, 1), stateHash: "0".repeat(64) }, ...good.slice(2)],
      failures.stale,
    ],
  ];
  for (const [citations, message] of cases)
    expect(
      (await batchedOutcome([...good.slice(2), ...citations])).message,
    ).toContain(message);
});

test("a batched history without a usable hint or index is rebuilt from its entries", async () => {
  const [hintless, corrupt, unindexed] = await groupHistories(3);
  if (!hintless || !corrupt || !unindexed) throw new Error("Missing groups");
  const references = [...hintless, ...corrupt, ...unindexed];
  const hints = (group: readonly ReferencedPrincipalHead[]) =>
    eq(principalHistoryProgress.principalId, principal(group, 1).principalId);
  await db.delete(principalHistoryProgress).where(hints(hintless));
  await db
    .update(principalHistoryProgress)
    .set({ progress: "corrupt" })
    .where(hints(corrupt));
  const undo = new Error("keep the other tests' index nodes");
  await expect(
    db.transaction(async (tx) => {
      await tx.delete(principalHistoryIndexNodes);
      const policies = await loadPrincipalPolicySelections(tx, references);
      expect(
        policies.flatMap(({ retainedHistory }) =>
          retainedHistory.map(({ state }) => principalHistoryHead(state)),
        ),
      ).toEqual(references);
      throw undo;
    }),
  ).rejects.toBe(undo);
});

test("a bounded batch asks to prepare the first unprepared history", async () => {
  const [prepared] = await groupHistories(1);
  const [first, second] = await groupHistories(2, false);
  if (!prepared || !first || !second) throw new Error("Missing groups");
  await expect(
    withBoundedPrincipalHistory(() =>
      db.transaction((tx) =>
        loadPrincipalPolicySelections(tx, [...prepared, ...second, ...first]),
      ),
    ),
  ).rejects.toMatchObject({
    request: { head: { principalId: principal(second, 1).principalId } },
  });
});
