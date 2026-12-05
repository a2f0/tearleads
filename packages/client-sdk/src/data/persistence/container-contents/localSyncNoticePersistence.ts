import { count, desc, eq, inArray } from "drizzle-orm";
import { localSyncNotices, localSyncNoticeTables } from "../../sqlite/schema";
import { getClientSQLitePersistenceRuntime } from "../../sqlite/sqlitePersistenceRuntime";
import {
  type ExecSql,
  ensureSqlTables,
  runSerializedSqlMutation,
} from "../../sqlite/sqlSchema";
import {
  type LocalSyncNotice,
  type LocalSyncNoticeKind,
  parseSyncRefusalCode,
  type SyncRefusalCode,
} from "../../sync/syncAttention";

export const MAX_LOCAL_SYNC_NOTICES = 200;

export interface RecordLocalSyncNoticeInput {
  readonly id?: string | undefined;
  readonly kind: LocalSyncNoticeKind;
  readonly message: string;
  readonly objectId: string;
  readonly organizationId: string | null;
  readonly refusalCode: SyncRefusalCode;
}

function parseLocalSyncNoticeKind(value: string): LocalSyncNoticeKind {
  return value === "container_move_reverted"
    ? value
    : "container_move_reverted";
}

export class LocalSyncNoticeRepository {
  constructor(
    private readonly execSql: ExecSql,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async ensureSchema(): Promise<void> {
    await ensureSqlTables(this.execSql, localSyncNoticeTables);
  }

  async recordNotice(
    input: RecordLocalSyncNoticeInput,
  ): Promise<LocalSyncNotice> {
    await this.ensureSchema();
    const notice: LocalSyncNotice = {
      createdAt: this.now().toISOString(),
      id: input.id ?? crypto.randomUUID(),
      kind: input.kind,
      message: input.message,
      objectId: input.objectId,
      organizationId: input.organizationId,
      refusalCode: input.refusalCode,
    };
    await runSerializedSqlMutation(this.execSql, async (lockedExecSql) => {
      await getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
        async (tx) => {
          await tx
            .insert(localSyncNotices)
            .values({
              createdAt: notice.createdAt,
              id: notice.id,
              kind: notice.kind,
              message: notice.message,
              objectId: notice.objectId,
              organizationId: notice.organizationId,
              refusalCode: notice.refusalCode,
            })
            .run();
          const orderedRows = await tx
            .select({ id: localSyncNotices.id })
            .from(localSyncNotices)
            .orderBy(
              desc(localSyncNotices.createdAt),
              desc(localSyncNotices.id),
            );
          const overflowRows = orderedRows.slice(MAX_LOCAL_SYNC_NOTICES);
          if (overflowRows.length > 0) {
            await tx
              .delete(localSyncNotices)
              .where(
                inArray(
                  localSyncNotices.id,
                  overflowRows.map((row) => row.id),
                ),
              )
              .run();
          }
        },
        { behavior: "immediate" },
      );
    });
    return notice;
  }

  async listNotices(): Promise<LocalSyncNotice[]> {
    await this.ensureSchema();
    const rows = await getClientSQLitePersistenceRuntime(this.execSql)
      .db.select({
        createdAt: localSyncNotices.createdAt,
        id: localSyncNotices.id,
        kind: localSyncNotices.kind,
        message: localSyncNotices.message,
        objectId: localSyncNotices.objectId,
        organizationId: localSyncNotices.organizationId,
        refusalCode: localSyncNotices.refusalCode,
      })
      .from(localSyncNotices)
      .orderBy(desc(localSyncNotices.createdAt), desc(localSyncNotices.id));
    return rows.map((row) => ({
      createdAt: row.createdAt,
      id: row.id,
      kind: parseLocalSyncNoticeKind(row.kind),
      message: row.message,
      objectId: row.objectId,
      organizationId: row.organizationId ?? null,
      refusalCode: parseSyncRefusalCode(row.refusalCode) ?? "server_rejected",
    }));
  }

  async countNotices(): Promise<number> {
    await this.ensureSchema();
    const rows = await getClientSQLitePersistenceRuntime(this.execSql)
      .db.select({ total: count() })
      .from(localSyncNotices);
    return Number(rows[0]?.total ?? 0);
  }

  async dismissNotice(id: string): Promise<boolean> {
    await this.ensureSchema();
    return runSerializedSqlMutation(this.execSql, async (lockedExecSql) => {
      const deleted = await getClientSQLitePersistenceRuntime(lockedExecSql)
        .db.delete(localSyncNotices)
        .where(eq(localSyncNotices.id, id))
        .returning({ id: localSyncNotices.id });
      return deleted.length > 0;
    });
  }
}
