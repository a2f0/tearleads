import { beforeAll, expect, test } from "bun:test";
import { signedRecoveryHistory } from "../../../../test/helpers/data/principalHistoryRecovery";
import { createPublicHistoryFixture } from "../../../../test/helpers/data/publicPrincipalHistory";
import { principalHistoryStages } from "../../../data/sqlite/schema/principalHistoryStageSchema";
import { createExecSql, type ExecSql } from "../../../data/sqlite/sqlSchema";
import { recoverPublicPrincipalHistory } from "./recoverPublicPrincipalHistory";

let history: Awaited<ReturnType<typeof signedRecoveryHistory>>;
beforeAll(async () => {
  history = await signedRecoveryHistory(35);
}, 30_000);

type ProgressRead = "stage" | "prefix" | "stage+prefix";

/** The fixture with its keyed stage and prefix reads recorded in order. */
async function readRecordingFixture() {
  const f = await createPublicHistoryFixture(history);
  const reads: {
    kind: ProgressRead;
    sql: string;
    bind: Parameters<ExecSql>[1];
  }[] = [];
  const execSql: ExecSql = createExecSql({
    exec: async ({ sql, bind, rowMode }) => {
      const stage =
        sql.startsWith("select ") &&
        sql.includes('"principal_history_stages"."id" = ?');
      const prefix =
        sql.startsWith("select ") &&
        sql.includes('"principal_history_prefixes"."scope_id" = ?');
      if (stage || prefix)
        reads.push({
          kind: stage && prefix ? "stage+prefix" : stage ? "stage" : "prefix",
          sql,
          bind,
        });
      return {
        rows: await f.options.execSql(
          sql,
          bind,
          rowMode ? { rowMode } : undefined,
        ),
      };
    },
  });
  return { ...f, options: { ...f.options, execSql }, reads };
}

test("a reusing reader loads its stage and prefix in one primary-key statement", async () => {
  const f = await readRecordingFixture();
  try {
    await recoverPublicPrincipalHistory(f.options);
    expect(f.reads[0]?.kind).toBe("stage+prefix");
    f.reads.length = 0;
    f.requests.length = 0;
    const warm = await recoverPublicPrincipalHistory(f.options);
    // Was two: the stage by id, which found nothing, then the prefix. The
    // prefix the shared read returned proves the head without a request.
    expect(f.reads.map(({ kind }) => kind)).toEqual(["stage+prefix"]);
    expect(f.requests).toEqual([]);
    expect(warm.history.currentEntry.state.version).toBe(35);

    const [read] = f.reads;
    if (!read) throw new Error("Missing production progress read");
    const plan = await f.options.execSql(
      `EXPLAIN QUERY PLAN ${read.sql}`,
      read.bind,
    );
    const details = plan.map((row) => String(Reflect.get(row, "detail")));
    expect(details).toContainEqual(
      expect.stringContaining(
        "SEARCH principal_history_stages USING INDEX sqlite_autoindex_principal_history_stages_1 (id=?)",
      ),
    );
    expect(details).toContainEqual(
      expect.stringContaining(
        "SEARCH principal_history_prefixes USING INDEX sqlite_autoindex_principal_history_prefixes_1 (scope_id=?)",
      ),
    );
    expect(details.some((detail) => detail.includes("SCAN principal_"))).toBe(
      false,
    );

    // A replay may not reuse saved progress, so it reads only its stage.
    f.reads.length = 0;
    await recoverPublicPrincipalHistory({ ...f.options, replay: true });
    expect(f.reads[0]?.kind).toBe("stage");
    expect(f.reads.map(({ kind }) => kind)).not.toContain("stage+prefix");
    expect(f.requests).toEqual([0, 32]);
  } finally {
    f.close();
  }
});

/** Leaves the stage an interrupted recovery saved after version 32. */
async function interruptedFixture() {
  const f = await readRecordingFixture();
  f.controls.failAfter = 32;
  await expect(recoverPublicPrincipalHistory(f.options)).rejects.toMatchObject({
    name: "PrincipalPolicyHistoryReadError",
  });
  f.controls.failAfter = null;
  f.reads.length = 0;
  f.requests.length = 0;
  return f;
}

test("a saved stage is resumed from the shared read", async () => {
  const f = await interruptedFixture();
  try {
    await recoverPublicPrincipalHistory({
      ...f.options,
      historyReader: f.client(),
    });
    expect(f.reads[0]?.kind).toBe("stage+prefix");
    expect(f.requests).toEqual([32]);
    expect(await f.db.select().from(principalHistoryStages)).toEqual([]);
  } finally {
    f.close();
  }
});

test("a discarded stage's prefix is read again after the discard", async () => {
  const f = await interruptedFixture();
  try {
    // A stage another organization saved is not resumed: it is discarded,
    // and the prefix is read after that write rather than taken from before.
    await f.db
      .update(principalHistoryStages)
      .set({ organizationId: "another-organization" })
      .run();
    await recoverPublicPrincipalHistory({
      ...f.options,
      historyReader: f.client(),
    });
    // The shared read, the discard's own check of the stage, the prefix.
    expect(f.reads.slice(0, 3).map(({ kind }) => kind)).toEqual([
      "stage+prefix",
      "stage",
      "prefix",
    ]);
    expect(f.requests).toEqual([0, 32]);
    expect(await f.db.select().from(principalHistoryStages)).toEqual([]);
  } finally {
    f.close();
  }
});
