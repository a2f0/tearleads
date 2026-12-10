import { sqlContainerContentsPersistence } from "../../../data/persistence/container-contents/containerContentsPersistence";
import {
  buildRecoveryFolderOrganizationFilter,
  getRecoveryFolderMovesSql,
  getRetainedContainerMetadataSql,
} from "../../../data/persistence/container-contents/containerRecoveryPersistence";
import { getLocalSyncNoticeScopeSql } from "../../../data/persistence/container-contents/localSyncNoticePersistence";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { LOCAL_INTENT_LANES } from "../../../data/sqlite/schema";
import { SQLITE_BOUND_VARIABLE_BUDGET } from "../../../data/sqlite/sqliteBindBudget";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { hydratedProjectionSql } from "../documentQueries/hydrationSql";
import {
  getOrphanedDocumentQueryBind,
  getOrphanedDocumentWhereSql,
  normalizeAccessibleOrganizationIds,
} from "../documentQueries/orphanedDocumentSql";
import { getOrphanedDocumentExistsSql } from "../documentQueries/sql";
import type { RecoveryOrganizationQueryInput } from "./folderRecovery";

export interface RecoverySummary {
  /** Recovery items and notices attributed to the active org or unattributed local state. */
  readonly activeOrgItemCount: number;
  /** Recovery items and notices attributed to organizations no longer in `accessibleOrganizationIds`. */
  readonly detachedOrgItemCount: number;
  readonly noticeCount: number;
  readonly orphanedDocumentCount: number;
  /** Queued folder moves whose target parent container is missing locally. */
  readonly pendingFolderMoveCount: number;
  readonly retainedFolderCount: number;
  readonly totalCount: number;
}

function classifyOrgBucket(
  organizationId: string | null,
  accessibleSet: ReadonlySet<string> | null,
): "active" | "detached" {
  if (
    accessibleSet !== null &&
    organizationId !== null &&
    organizationId.length > 0 &&
    !accessibleSet.has(organizationId)
  ) {
    return "detached";
  }
  return "active";
}

function accumulateOrgCounts(
  rows: ReadonlyArray<Record<string, unknown>>,
  accessibleSet: ReadonlySet<string> | null,
): { active: number; detached: number; total: number } {
  let active = 0;
  let detached = 0;
  for (const row of rows) {
    const rawOrg = Reflect.get(row, "organization_id");
    const orgId =
      typeof rawOrg === "string" && rawOrg.length > 0 ? rawOrg : null;
    const count = Number(Reflect.get(row, "item_count") ?? 0);
    if (classifyOrgBucket(orgId, accessibleSet) === "detached") {
      detached += count;
    } else {
      active += count;
    }
  }
  return { active, detached, total: active + detached };
}

/** Each recovery source the summary counts, as tagged in its read. */
type RecoverySummarySource = "documents" | "moves" | "notices" | "retained";

/**
 * The recovery sources as the arms of one read, each tagged with its source
 * and grouped by organization. The folder arms drop out when there is no
 * organization to scope them by, as their separate reads did.
 */
function recoverySummaryArms(
  input: RecoveryOrganizationQueryInput,
  accessible: string[] | undefined,
): { bind: string[]; sql: string }[] {
  const arm = (
    source: RecoverySummarySource,
    column: string,
    from: string,
    bind: ReadonlyArray<string>,
  ) => ({
    bind: [...bind],
    sql: `SELECT '${source}' AS source, ${column} AS organization_id, COUNT(*) AS item_count
     ${from}
     GROUP BY ${column}`,
  });
  const arms = [
    arm(
      "documents",
      "d.organization_id",
      `FROM document_projection d
       WHERE ${hydratedProjectionSql("d.local_id", "documents")}
         AND ${getOrphanedDocumentWhereSql({
           accessibleOrganizationIds: accessible,
           currentOrganizationId: input.currentOrganizationId,
           documentIdSql: "d.document_id",
           projectionAlias: "d",
         })}`,
      getOrphanedDocumentQueryBind(input.currentOrganizationId, accessible),
    ),
  ];
  const retainedFilter = buildRecoveryFolderOrganizationFilter(
    "r.organization_id",
    input.currentOrganizationId,
    accessible,
  );
  if (retainedFilter) {
    arms.push(
      arm(
        "retained",
        "r.organization_id",
        `FROM dormant_container_metadata r
         WHERE ${retainedFilter.sql}
           AND NOT EXISTS (SELECT 1 FROM containers c WHERE c.id = r.container_id)`,
        retainedFilter.bind,
      ),
    );
  }
  const moveFilter = buildRecoveryFolderOrganizationFilter(
    "c.organization_id",
    input.currentOrganizationId,
    accessible,
  );
  if (moveFilter) {
    arms.push(
      arm(
        "moves",
        "c.organization_id",
        `FROM containers c
         JOIN local_intents i
           ON i.lane = ? AND i.subject_id = c.id AND i.target_container_id = c.parent_id
         WHERE ${moveFilter.sql}
           AND i.sync_status IN ('pending', 'blocked')
           AND NOT EXISTS (SELECT 1 FROM containers p WHERE p.id = c.parent_id)`,
        [LOCAL_INTENT_LANES.containerMove, ...moveFilter.bind],
      ),
    );
  }
  const noticeFilter = getLocalSyncNoticeScopeSql("n.organization_id", {
    accessibleOrganizationIds: accessible,
    currentOrganizationId: input.currentOrganizationId,
  });
  arms.push(
    arm(
      "notices",
      "n.organization_id",
      `FROM local_sync_notices n WHERE ${noticeFilter.sql}`,
      noticeFilter.bind,
    ),
  );
  return arms;
}

/**
 * The arms as one `UNION ALL` statement, so a refresh is one read and the
 * four counts come from one snapshot. Every arm repeats the accessible
 * organizations, so a caller in so many that the statement would outgrow the
 * bind budget reads arm by arm instead.
 */
function recoverySummaryStatements(
  arms: ReadonlyArray<{ bind: string[]; sql: string }>,
): ReadonlyArray<{ bind: string[]; sql: string }> {
  const bind = arms.flatMap((arm) => arm.bind);
  return bind.length > SQLITE_BOUND_VARIABLE_BUDGET
    ? arms
    : [{ bind, sql: arms.map((arm) => arm.sql).join("\nUNION ALL\n") }];
}

export async function getRecoverySummary(
  execSql: ExecSql,
  input: RecoveryOrganizationQueryInput,
): Promise<RecoverySummary> {
  await sqlDocumentsPersistence.ensureSchema(execSql);
  // Also creates `local_sync_notices`, which the notices arm reads.
  await sqlContainerContentsPersistence.ensureSchema(execSql);

  const accessible = normalizeAccessibleOrganizationIds(
    input.accessibleOrganizationIds,
  );
  const accessibleSet = accessible !== undefined ? new Set(accessible) : null;

  const rows: Record<string, unknown>[] = [];
  for (const statement of recoverySummaryStatements(
    recoverySummaryArms(input, accessible),
  ))
    rows.push(...(await execSql(statement.sql, statement.bind)));
  const counts = (source: RecoverySummarySource) =>
    accumulateOrgCounts(
      rows.filter((row) => Reflect.get(row, "source") === source),
      accessibleSet,
    );
  const docs = counts("documents");
  const retained = counts("retained");
  const localMoves = counts("moves");
  const notices = counts("notices");

  const activeOrgItemCount =
    docs.active + retained.active + localMoves.active + notices.active;
  const detachedOrgItemCount =
    docs.detached + retained.detached + localMoves.detached + notices.detached;
  const orphanedDocumentCount = docs.total;
  const retainedFolderCount = retained.total;
  const pendingFolderMoveCount = localMoves.total;
  const noticeCount = notices.total;

  return {
    activeOrgItemCount,
    detachedOrgItemCount,
    noticeCount,
    orphanedDocumentCount,
    pendingFolderMoveCount,
    retainedFolderCount,
    totalCount:
      orphanedDocumentCount +
      retainedFolderCount +
      pendingFolderMoveCount +
      noticeCount,
  };
}

export async function hasOrphanedDocumentsInRecovery(
  execSql: ExecSql,
  input: RecoveryOrganizationQueryInput,
): Promise<boolean> {
  await sqlDocumentsPersistence.ensureSchema(execSql);
  const retainedFilter = buildRecoveryFolderOrganizationFilter(
    "d.organization_id",
    input.currentOrganizationId,
    input.accessibleOrganizationIds,
  );
  const moveFilter = buildRecoveryFolderOrganizationFilter(
    "c.organization_id",
    input.currentOrganizationId,
    input.accessibleOrganizationIds,
  );
  const folderProbes =
    retainedFilter && moveFilter
      ? `OR EXISTS(${getRetainedContainerMetadataSql(retainedFilter.sql)}) OR EXISTS(${getRecoveryFolderMovesSql(moveFilter.sql)})`
      : "";
  if (retainedFilter && moveFilter)
    await sqlContainerContentsPersistence.ensureSchema(execSql);
  const orphanBind = getOrphanedDocumentQueryBind(
    input.currentOrganizationId,
    input.accessibleOrganizationIds,
  );
  const rows = await execSql(
    `SELECT (EXISTS(${getOrphanedDocumentExistsSql(input.accessibleOrganizationIds)}) ${folderProbes}) AS found`,
    [
      ...orphanBind,
      ...orphanBind,
      ...(retainedFilter && moveFilter
        ? [
            ...retainedFilter.bind,
            LOCAL_INTENT_LANES.containerMove,
            ...moveFilter.bind,
          ]
        : []),
    ],
  );
  return Number(Object.values(rows[0] ?? {})[0] ?? 0) !== 0;
}
