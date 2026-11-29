import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { principalHistoryPrefixes } from "../../sqlite/schema/principalHistoryEvidenceSchema";
import { principalHistoryStages } from "../../sqlite/schema/principalHistoryStageSchema";
import { getClientSQLitePersistenceRuntime } from "../../sqlite/sqlitePersistenceRuntime";
import { createExecSql } from "../../sqlite/sqlSchema";
import { PrincipalHistoryRepository } from "./principalHistoryRepository";

const stage = {
  id: "stage-1",
  organizationId: "org-1",
  currentJson: "{}",
  afterVersion: 3,
  complete: true,
  progress: "stage-progress",
};
const prefix = {
  scopeId: "scope-1",
  organizationId: "org-1",
  version: 4,
  headJson: "{}",
  currentJson: "{}",
  progress: "prefix-progress",
};

test("the joined read returns each row exactly when its primary key matched", async () => {
  const f = await createTestExecSql("principal-history-stage-and-prefix");
  const statements: string[] = [];
  const execSql = createExecSql({
    exec: async ({ sql, bind, rowMode }) => {
      statements.push(sql);
      return {
        rows: await f.execSql(sql, bind, rowMode ? { rowMode } : undefined),
      };
    },
  });
  try {
    const repository = new PrincipalHistoryRepository(execSql);
    const load = () =>
      repository.loadPrincipalHistoryStageAndPrefix(stage.id, prefix.scopeId);
    expect(await load()).toEqual({ stage: null, stored: null });

    const { db } = getClientSQLitePersistenceRuntime(f.execSql);
    await db
      .insert(principalHistoryStages)
      .values({ ...stage, scopeId: prefix.scopeId, touchedAt: 5 })
      .run();
    expect(await load()).toEqual({ stage, stored: null });

    // The prefix's nullable root hash is null: only its key says it exists.
    await db.insert(principalHistoryPrefixes).values(prefix).run();
    const stored = { prefix, rootHash: null };
    expect(await load()).toEqual({ stage, stored });
    expect(
      await repository.loadPrincipalHistoryStageAndPrefix(
        "another-stage",
        prefix.scopeId,
      ),
    ).toEqual({ stage: null, stored });
    expect(
      await repository.loadPrincipalHistoryStageAndPrefix(
        stage.id,
        "another-scope",
      ),
    ).toEqual({ stage, stored: null });

    // Presence is read from the first column selected for each side, so
    // that column must be the side's primary key whatever the shared column
    // sets list first.
    const selected = (statements.at(-1) ?? "")
      .slice("select ".length)
      .split(" from ")[0]
      ?.split(", ");
    const firstOf = (table: string) =>
      selected?.find((column) => column.startsWith(`"${table}".`));
    expect(firstOf("principal_history_stages")).toBe(
      '"principal_history_stages"."id"',
    );
    expect(firstOf("principal_history_prefixes")).toBe(
      '"principal_history_prefixes"."scope_id"',
    );
  } finally {
    f.close();
  }
});
