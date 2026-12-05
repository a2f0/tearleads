import { sqlContainerContentsPersistence } from "../../../data/persistence/container-contents/containerContentsPersistence";
import {
  buildRecoveryFolderOrganizationFilter,
  getRecoveryFolderMovesSql,
  getRetainedContainerMetadataSql,
} from "../../../data/persistence/container-contents/containerRecoveryPersistence";
import { LocalSyncNoticeRepository } from "../../../data/persistence/container-contents/localSyncNoticePersistence";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import {
  LOCAL_INTENT_LANES,
  localSyncNoticeTables,
} from "../../../data/sqlite/schema";
import { type ExecSql, ensureSqlTables } from "../../../data/sqlite/sqlSchema";
import { hydratedProjectionSql } from "../documentQueries/hydrationSql";
import {
  getOrphanedDocumentQueryBind,
  getOrphanedDocumentWhereSql,
  normalizeAccessibleOrganizationIds,
} from "../documentQueries/orphanedDocumentSql";
import { getOrphanedDocumentExistsSql } from "../documentQueries/sql";
import type { RecoveryOrganizationQueryInput } from "./folderRecovery";

export interface RecoverySummary {
  readonly activeOrgCount: number;
  readonly detachedOrgCount: number;
  readonly localOrphanFolderCount: number;
  readonly noticeCount: number;
  readonly orphanedDocumentCount: number;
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

export async function getRecoverySummary(
  execSql: ExecSql,
  input: RecoveryOrganizationQueryInput,
): Promise<RecoverySummary> {
  await sqlDocumentsPersistence.ensureSchema(execSql);
  await sqlContainerContentsPersistence.ensureSchema(execSql);

  const accessible = normalizeAccessibleOrganizationIds(
    input.accessibleOrganizationIds,
  );
  const accessibleSet = accessible !== undefined ? new Set(accessible) : null;

  const orphanDocRows = await execSql(
    `SELECT d.organization_id AS organization_id, COUNT(*) AS item_count
     FROM document_projection d
     WHERE ${hydratedProjectionSql("d.local_id", "documents")}
       AND ${getOrphanedDocumentWhereSql({
         accessibleOrganizationIds: accessible,
         currentOrganizationId: input.currentOrganizationId,
         documentIdSql: "d.document_id",
         projectionAlias: "d",
       })}
     GROUP BY d.organization_id`,
    [...getOrphanedDocumentQueryBind(input.currentOrganizationId, accessible)],
  );

  const retainedFilter = buildRecoveryFolderOrganizationFilter(
    "d.organization_id",
    input.currentOrganizationId,
    accessible,
  );
  const retainedRows = retainedFilter
    ? await execSql(
        `SELECT d.organization_id AS organization_id, COUNT(*) AS item_count
         FROM dormant_container_metadata d
         WHERE ${retainedFilter.sql}
           AND NOT EXISTS (SELECT 1 FROM containers c WHERE c.id = d.container_id)
         GROUP BY d.organization_id`,
        retainedFilter.bind,
      )
    : [];

  const moveFilter = buildRecoveryFolderOrganizationFilter(
    "c.organization_id",
    input.currentOrganizationId,
    accessible,
  );
  const localMoveRows = moveFilter
    ? await execSql(
        `SELECT c.organization_id AS organization_id, COUNT(*) AS item_count
         FROM containers c
         JOIN local_intents i
           ON i.lane = ? AND i.subject_id = c.id AND i.target_container_id = c.parent_id
         WHERE ${moveFilter.sql}
           AND i.sync_status IN ('pending', 'blocked')
           AND NOT EXISTS (SELECT 1 FROM containers p WHERE p.id = c.parent_id)
         GROUP BY c.organization_id`,
        [LOCAL_INTENT_LANES.containerMove, ...moveFilter.bind],
      )
    : [];

  const noticeCount = await new LocalSyncNoticeRepository(
    execSql,
  ).countNotices();

  const docs = accumulateOrgCounts(orphanDocRows, accessibleSet);
  const retained = accumulateOrgCounts(retainedRows, accessibleSet);
  const localMoves = accumulateOrgCounts(localMoveRows, accessibleSet);

  const activeOrgCount = docs.active + retained.active + localMoves.active;
  const detachedOrgCount =
    docs.detached + retained.detached + localMoves.detached;
  const orphanedDocumentCount = docs.total;
  const retainedFolderCount = retained.total;
  const localOrphanFolderCount = localMoves.total;

  return {
    activeOrgCount,
    detachedOrgCount,
    localOrphanFolderCount,
    noticeCount,
    orphanedDocumentCount,
    retainedFolderCount,
    totalCount:
      orphanedDocumentCount +
      retainedFolderCount +
      localOrphanFolderCount +
      noticeCount,
  };
}

export async function hasOrphanedDocumentsInRecovery(
  execSql: ExecSql,
  input: RecoveryOrganizationQueryInput,
): Promise<boolean> {
  await sqlDocumentsPersistence.ensureSchema(execSql);
  await ensureSqlTables(execSql, localSyncNoticeTables);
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
    `SELECT (EXISTS(${getOrphanedDocumentExistsSql(input.accessibleOrganizationIds)}) ${folderProbes} OR EXISTS(SELECT 1 FROM local_sync_notices)) AS found`,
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
