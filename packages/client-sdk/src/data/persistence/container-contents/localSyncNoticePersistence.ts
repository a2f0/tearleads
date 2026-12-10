import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNull,
  notInArray,
  or,
  type SQL,
} from "drizzle-orm";
import { localSyncNotices, localSyncNoticeTables } from "../../sqlite/schema";
import {
  type ClientSQLiteTransactionScope,
  getClientSQLitePersistenceRuntime,
} from "../../sqlite/sqlitePersistenceRuntime";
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

export interface LocalSyncNoticeOrganizationScope {
  readonly accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  readonly currentOrganizationId?: string | null | undefined;
}

function parseLocalSyncNoticeKind(value: string): LocalSyncNoticeKind | null {
  return value === "container_move_reverted" ? value : null;
}

function normalizeScopeIds(
  ids: ReadonlyArray<string> | undefined,
): string[] | undefined {
  if (ids === undefined) return undefined;
  const normalized = Array.from(
    new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0)),
  );
  return normalized.length > 0 ? normalized : undefined;
}

function buildNoticeScopeWhere(
  scope: LocalSyncNoticeOrganizationScope,
): SQL | undefined {
  const currentOrgId = scope.currentOrganizationId?.trim() ?? "";
  const accessible = normalizeScopeIds(scope.accessibleOrganizationIds);
  const unattributed = or(
    isNull(localSyncNotices.organizationId),
    eq(localSyncNotices.organizationId, ""),
  );
  if (accessible === undefined) {
    if (currentOrgId.length === 0) return unattributed;
    return or(eq(localSyncNotices.organizationId, currentOrgId), unattributed);
  }
  const detached = and(notInArray(localSyncNotices.organizationId, accessible));
  if (currentOrgId.length === 0) {
    return or(unattributed, detached);
  }
  return or(
    eq(localSyncNotices.organizationId, currentOrgId),
    unattributed,
    detached,
  );
}

/**
 * `buildNoticeScopeWhere` as a raw predicate over `columnSql`, for a caller
 * that reads notices as one arm of a larger raw statement (the recovery
 * summary). The two must select the same notices.
 */
export function getLocalSyncNoticeScopeSql(
  columnSql: string,
  scope: LocalSyncNoticeOrganizationScope,
): { bind: string[]; sql: string } {
  const currentOrgId = scope.currentOrganizationId?.trim() ?? "";
  const accessible = normalizeScopeIds(scope.accessibleOrganizationIds) ?? [];
  const alternatives = [`${columnSql} IS NULL`, `${columnSql} = ''`];
  const bind: string[] = [];
  if (currentOrgId.length > 0) {
    alternatives.unshift(`${columnSql} = ?`);
    bind.push(currentOrgId);
  }
  if (accessible.length > 0) {
    alternatives.push(
      `${columnSql} NOT IN (${accessible.map(() => "?").join(", ")})`,
    );
    bind.push(...accessible);
  }
  return { bind, sql: `(${alternatives.join(" OR ")})` };
}

/**
 * Inserts one local sync notice and prunes overflow beyond
 * `MAX_LOCAL_SYNC_NOTICES` inside an existing SQLite transaction so a
 * structural revert and its user-facing notice commit atomically.
 */
export async function recordLocalSyncNoticeInTransaction(
  tx: ClientSQLiteTransactionScope,
  input: RecordLocalSyncNoticeInput,
  now: () => Date = () => new Date(),
): Promise<LocalSyncNotice> {
  const notice: LocalSyncNotice = {
    createdAt: now().toISOString(),
    id: input.id ?? crypto.randomUUID(),
    kind: input.kind,
    message: input.message,
    objectId: input.objectId,
    organizationId: input.organizationId,
    refusalCode: input.refusalCode,
  };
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
    .orderBy(desc(localSyncNotices.createdAt), desc(localSyncNotices.id));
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
  return notice;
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
    let recorded: LocalSyncNotice | null = null;
    await runSerializedSqlMutation(this.execSql, async (lockedExecSql) => {
      await getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
        async (tx) => {
          recorded = await recordLocalSyncNoticeInTransaction(
            tx,
            input,
            this.now,
          );
        },
        { behavior: "immediate" },
      );
    });
    if (!recorded) {
      throw new Error("Local sync notice failed to commit");
    }
    return recorded;
  }

  async listNotices(
    scope: LocalSyncNoticeOrganizationScope,
  ): Promise<LocalSyncNotice[]> {
    await this.ensureSchema();
    const whereClause = buildNoticeScopeWhere(scope);
    const query = getClientSQLitePersistenceRuntime(this.execSql)
      .db.select({
        createdAt: localSyncNotices.createdAt,
        id: localSyncNotices.id,
        kind: localSyncNotices.kind,
        message: localSyncNotices.message,
        objectId: localSyncNotices.objectId,
        organizationId: localSyncNotices.organizationId,
        refusalCode: localSyncNotices.refusalCode,
      })
      .from(localSyncNotices);
    const rows = whereClause
      ? await query
          .where(whereClause)
          .orderBy(desc(localSyncNotices.createdAt), desc(localSyncNotices.id))
      : await query.orderBy(
          desc(localSyncNotices.createdAt),
          desc(localSyncNotices.id),
        );
    return rows.flatMap((row) => {
      const kind = parseLocalSyncNoticeKind(row.kind);
      if (kind === null) return [];
      return [
        {
          createdAt: row.createdAt,
          id: row.id,
          kind,
          message: row.message,
          objectId: row.objectId,
          organizationId: row.organizationId ?? null,
          refusalCode:
            parseSyncRefusalCode(row.refusalCode) ?? "server_rejected",
        },
      ];
    });
  }

  async countNotices(scope: LocalSyncNoticeOrganizationScope): Promise<number> {
    await this.ensureSchema();
    const whereClause = buildNoticeScopeWhere(scope);
    const query = getClientSQLitePersistenceRuntime(this.execSql)
      .db.select({ total: count() })
      .from(localSyncNotices);
    const rows = whereClause ? await query.where(whereClause) : await query;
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
