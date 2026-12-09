import { describe, expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import { clientSqlTables } from "../../../data/sqlite/schema";
import { containerSyncWatermarks } from "../../../data/sqlite/schema/containerSyncWatermarkSchema";
import { getClientSQLitePersistenceRuntime } from "../../../data/sqlite/sqlitePersistenceRuntime";
import { ensureSqlTables } from "../../../data/sqlite/sqlTableSchema";
import {
  clearRemoteResetSyncCursors,
  isRemoteResetSyncCursor,
} from "./remoteResetCursorScope";

describe("remoteResetCursorScope", () => {
  test("matches and clears container_quarantine_parent markers for reset containers", async () => {
    const resetIds = new Set(["ctr-reset"]);
    expect(
      isRemoteResetSyncCursor({
        containerIds: resetIds,
        row: { laneId: "ctr-reset", laneKind: "container_quarantine_parent" },
      }),
    ).toBe(true);
    expect(
      isRemoteResetSyncCursor({
        containerIds: resetIds,
        row: { laneId: "ctr-keep", laneKind: "container_quarantine_parent" },
      }),
    ).toBe(false);

    const { close, execSql } = await createTestExecSql(
      "remote-reset-cursor-scope-test",
    );
    try {
      await ensureSqlTables(execSql, clientSqlTables);
      const runtime = getClientSQLitePersistenceRuntime(execSql);
      await runtime.transaction(async (tx) => {
        await tx
          .insert(containerSyncWatermarks)
          .values([
            {
              laneKind: "container_quarantine_parent",
              laneId: "ctr-reset",
              watermarkId: "ctr-parent",
              watermarkUpdatedAt: "1:1",
              cursorFormat: 2,
              updatedAt: "2026-04-01T00:00:00Z",
            },
            {
              laneKind: "container_quarantine_parent",
              laneId: "ctr-keep",
              watermarkId: "ctr-other",
              watermarkUpdatedAt: "1:1",
              cursorFormat: 2,
              updatedAt: "2026-04-01T00:00:00Z",
            },
          ])
          .run();

        await clearRemoteResetSyncCursors({
          containerIds: ["ctr-reset"],
          tx,
        });
      });

      const remaining = await runtime.db
        .select({ laneId: containerSyncWatermarks.laneId })
        .from(containerSyncWatermarks)
        .where(
          eq(containerSyncWatermarks.laneKind, "container_quarantine_parent"),
        )
        .all();
      expect(remaining.map((r) => r.laneId)).toEqual(["ctr-keep"]);
    } finally {
      close();
    }
  });
});
