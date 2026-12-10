import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { countingExecSql } from "../../../../test/helpers/data/statementCounting";
import { principalHistoryPrefixes } from "../../sqlite/schema/principalHistoryEvidenceSchema";
import { principalKeyEnvelopeArchive } from "../../sqlite/schema/principalHistoryRetentionSchema";
import { principalHistoryStages } from "../../sqlite/schema/principalHistoryStageSchema";
import { principalPolicyBundles } from "../../sqlite/schema/principalPolicySchema";
import { SQLITE_BOUND_VARIABLE_BUDGET } from "../../sqlite/sqliteBindBudget";
import { getClientSQLitePersistenceRuntime } from "../../sqlite/sqlitePersistenceRuntime";
import type { ExecSql } from "../../sqlite/sqlSchema";
import { PrincipalPolicyBundleRepository } from "../principalPolicy/principalPolicyBundleRepository";
import { principalKeyEnvelopeCandidateQuery } from "./principalKeyEnvelopeCandidates";

const KEY = "a".repeat(64);
const OTHER_KEY = "b".repeat(64);

/** Envelopes a row offers; `label` rides in `stateHash` to name the row. */
const envelopes = (label: string) =>
  JSON.stringify({
    envelopes: [],
    epoch: 1,
    principalId: "group-1",
    principalType: "group",
    stateHash: label,
  });

const current = (keyFingerprint: string, label: string) =>
  JSON.stringify({
    currentMemberEnvelopes: JSON.parse(envelopes(label)),
    currentState: { keyFingerprint },
  });

/** Every source holds an older and a newer row for `KEY`, plus decoys. */
async function seedCandidates(execSql: ExecSql) {
  const repository = new PrincipalPolicyBundleRepository(execSql);
  // Creates the tables.
  await repository.loadPrincipalKeyEnvelopeCandidates([]);
  const { db } = getClientSQLitePersistenceRuntime(execSql);
  const archive = (principalId: string, version: number, label: string) => ({
    envelopesJson: envelopes(label),
    keyFingerprint: KEY,
    organizationId: "org",
    principalId,
    principalType: "group",
    version,
  });
  await db
    .insert(principalKeyEnvelopeArchive)
    .values([
      archive("group-1", 3, "archive-old"),
      archive("group-2", 9, "archive-new"),
    ]);
  const bundle = (
    principalId: string,
    isCurrent: boolean,
    updatedAt: string,
    label: string,
    stateJson = JSON.stringify({ keyFingerprint: KEY }),
  ) => ({
    currentGrantsJson: "[]",
    currentMemberEnvelopesJson: envelopes(label),
    currentPayloadJson: "{}",
    currentProjectionJson: "[]",
    currentStateJson: stateJson,
    isCurrent,
    previousStatesJson: "[]",
    principalId,
    principalType: "group",
    stateHash: label,
    updatedAt,
  });
  await db.insert(principalPolicyBundles).values([
    bundle("group-1", true, "2026-01-02", "bundle-current-old"),
    bundle("group-2", true, "2026-01-05", "bundle-current-new"),
    bundle("group-1", false, "2026-01-08", "bundle-retained-new"),
    bundle("group-2", false, "2026-01-01", "bundle-retained-old"),
    // A corrupt cached state has no fingerprint and matches nothing.
    bundle("group-3", false, "2026-01-09", "bundle-corrupt", "not json"),
  ]);
  const prefix = (scopeId: string, version: number, label: string) => ({
    currentJson: current(KEY, label),
    headJson: "{}",
    organizationId: "org",
    progress: "{}",
    scopeId,
    version,
  });
  await db
    .insert(principalHistoryPrefixes)
    .values([
      prefix("scope-1", 2, "prefix-old"),
      prefix("scope-2", 5, "prefix-new"),
    ]);
  const stage = (
    id: string,
    afterVersion: number,
    complete: boolean,
    label: string,
    keyFingerprint = KEY,
  ) => ({
    afterVersion,
    complete,
    currentJson: current(keyFingerprint, label),
    id,
    organizationId: "org",
    progress: "{}",
    scopeId: "scope-1",
    touchedAt: 1,
  });
  await db.insert(principalHistoryStages).values([
    stage("stage-1", 1, true, "stage-complete-old"),
    stage("stage-2", 4, true, "stage-complete-new"),
    // Newer, but an incomplete stage offers nothing.
    stage("stage-3", 8, false, "stage-incomplete"),
    stage("stage-4", 6, true, "stage-other-key", OTHER_KEY),
  ]);
  return { db, repository };
}

test("key-envelope candidates read each fingerprint's five sources in one statement", async () => {
  const { close, execSql } = await createTestExecSql("envelope-candidates");
  try {
    await seedCandidates(execSql);
    const counted = countingExecSql(execSql);
    const repository = new PrincipalPolicyBundleRepository(counted.execSql);
    await repository.loadPrincipalKeyEnvelopeCandidates([]);
    let candidates: Awaited<
      ReturnType<typeof repository.loadPrincipalKeyEnvelopeCandidates>
    > = [];
    // One statement per distinct fingerprint (was five each: 15 for three).
    expect(
      await counted.count(async () => {
        candidates = await repository.loadPrincipalKeyEnvelopeCandidates([
          KEY,
          OTHER_KEY,
          KEY,
          "c".repeat(64),
        ]);
      }),
    ).toBe(3);
    // Source order within a fingerprint: archive, current bundle, retained
    // bundle, prefix, complete stage; each source's newest row only.
    expect(
      candidates.map((candidate) => [
        candidate.currentState.keyFingerprint,
        candidate.currentState.stateHash,
      ]),
    ).toEqual([
      [KEY, "archive-new"],
      [KEY, "bundle-current-new"],
      [KEY, "bundle-retained-new"],
      [KEY, "prefix-new"],
      [KEY, "stage-complete-new"],
      [OTHER_KEY, "stage-other-key"],
    ]);
  } finally {
    close();
  }
});

test("each key-envelope candidate arm searches its fingerprint index", async () => {
  const { close, execSql } = await createTestExecSql("envelope-candidate-plan");
  try {
    const { db } = await seedCandidates(execSql);
    const statement = principalKeyEnvelopeCandidateQuery(db, KEY).toSQL();
    // A fixed handful of variables per statement, whatever the list length.
    expect(statement.params).toHaveLength(13);
    expect(statement.params.length).toBeLessThan(SQLITE_BOUND_VARIABLE_BUDGET);
    const plan = await execSql(
      `EXPLAIN QUERY PLAN ${statement.sql}`,
      statement.params.map((value) =>
        typeof value === "number" ? value : String(value),
      ),
    );
    const details = plan.map((row) => String(Reflect.get(row, "detail")));
    // The arms' own subqueries are the only scans; no table is scanned and
    // nothing is sorted or materialized.
    expect(
      details.filter(
        (detail) =>
          /^(SEARCH|SCAN) principal_/.test(detail) ||
          /TEMP B-TREE|MATERIALIZE/.test(detail),
      ),
    ).toEqual([
      "SEARCH principal_key_envelope_archive USING INDEX principal_key_envelope_archive_fingerprint_idx (key_fingerprint=?)",
      "SEARCH principal_policy_bundles USING INDEX principal_policy_bundles_key_fingerprint_idx (<expr>=? AND is_current=?)",
      "SEARCH principal_policy_bundles USING INDEX principal_policy_bundles_key_fingerprint_idx (<expr>=? AND is_current=?)",
      "SEARCH principal_history_prefixes USING INDEX principal_history_prefixes_key_fingerprint_idx (<expr>=?)",
      "SEARCH principal_history_stages USING INDEX principal_history_stages_key_fingerprint_idx (<expr>=? AND complete=?)",
    ]);
  } finally {
    close();
  }
});
