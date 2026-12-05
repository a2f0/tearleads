import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { localSchemaMigrations } from "../../sqlite/migrations/localSchemaMigrations";
import { migrateLocalSchema } from "../../sqlite/migrations/migrateLocalSchema";
import {
  LocalSyncNoticeRepository,
  MAX_LOCAL_SYNC_NOTICES,
} from "./localSyncNoticePersistence";

const VERSION_23_STEPS = localSchemaMigrations.filter(
  ({ version }) => version <= 23,
);

test("migration v24 creates local_sync_notices and LocalSyncNoticeRepository bounds and dismisses notices", async () => {
  const { close, execSql } = await createTestExecSql(
    "local-sync-notices-v24-and-repo",
  );
  try {
    await migrateLocalSchema(execSql, { migrations: VERSION_23_STEPS });
    await migrateLocalSchema(execSql);

    const tables = await execSql(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'local_sync_notices'`,
    );
    expect(tables).toEqual([{ name: "local_sync_notices" }]);

    let tick = 0;
    const repo = new LocalSyncNoticeRepository(
      execSql,
      () => new Date(Date.UTC(2026, 11, 5, 0, 0, tick++)),
    );
    const first = await repo.recordNotice({
      kind: "container_move_reverted",
      message: "Folder move was reverted because its path would exceed depth.",
      objectId: "folder-1",
      organizationId: "org-1",
      refusalCode: "path_too_deep",
    });
    const second = await repo.recordNotice({
      kind: "container_move_reverted",
      message: "Folder move was reverted because rekey limit was reached.",
      objectId: "folder-2",
      organizationId: "org-2",
      refusalCode: "carried_rekey_limit_reached",
    });

    const allVisibleScope = {
      accessibleOrganizationIds: ["org-1"],
      currentOrganizationId: "org-1",
    };
    expect(await repo.countNotices(allVisibleScope)).toBe(2);
    expect(
      (await repo.listNotices(allVisibleScope)).map((notice) => notice.id),
    ).toEqual([second.id, first.id]);
    expect(await repo.dismissNotice(first.id)).toBe(true);
    expect(await repo.dismissNotice(first.id)).toBe(false);
    expect(
      (await repo.listNotices(allVisibleScope)).map((notice) => notice.id),
    ).toEqual([second.id]);

    // Retention pruning bounds total stored rows at MAX_LOCAL_SYNC_NOTICES.
    for (let i = 0; i < MAX_LOCAL_SYNC_NOTICES + 5; i += 1) {
      await repo.recordNotice({
        id: `notice-${String(i).padStart(4, "0")}`,
        kind: "container_move_reverted",
        message: "Reverted",
        objectId: `folder-${i}`,
        organizationId: "org-1",
        refusalCode: "path_too_deep",
      });
    }
    expect(await repo.countNotices(allVisibleScope)).toBe(
      MAX_LOCAL_SYNC_NOTICES,
    );
  } finally {
    close();
  }
});
