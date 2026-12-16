import type { DocumentSummary } from "../../../data/documents/documentSummary";
import { ensureContainerTables } from "../../../data/persistence/container-contents/containerPersistence";
import {
  ContainerSyncWatermarkRepository,
  containerContentsSyncLane,
} from "../../../data/persistence/container-contents/containerSyncWatermarkPersistence";
import { documentAvatarColumnSql } from "../../../data/persistence/container-contents/documentAvatarColumn";
import {
  DocumentContainerProjectionRepository,
  deleteContainerDocumentTombstonePlacementRows,
} from "../../../data/persistence/container-contents/documentContainerProjectionPersistence";
import { loadLinkedDocumentSummaryRow } from "../../../data/persistence/container-contents/linkedDocumentSummary";
import { LocalSyncNoticeRepository } from "../../../data/persistence/container-contents/localSyncNoticePersistence";
import {
  applyContainerDocumentTombstones as applyPersistedContainerDocumentTombstones,
  sqlDocumentsPersistence,
  upsertDiscoveredDocuments,
} from "../../../data/persistence/documents/documentsPersistence";
import { localIntentTables } from "../../../data/sqlite/schema";
import { type ExecSql, ensureSqlTables } from "../../../data/sqlite/sqlSchema";
import {
  listPendingWrites,
  resetPendingWriteRetryState,
} from "../pendingWrites";
import { createFolderRecoveryQueries } from "../recovery/folderRecovery";
import {
  getRecoverySummary,
  hasOrphanedDocumentsInRecovery,
} from "../recovery/recoverySummary";
import type { ContainerDocumentObjectSyncState } from "../syncState";
import { hydratedProjectionSql } from "./hydrationSql";
import {
  getOrphanedDocumentQueryBind,
  getOrphanedDocumentWhereSql,
} from "./orphanedDocumentSql";
import { listPendingDownloads } from "./pendingDownloads";
import {
  mapContainerContentsDocumentSummaryRow,
  mapContainerContentsDocumentSyncStateRow,
  mapContainerItemRow,
} from "./rows";
import { listContainerDocumentSidebarWindow } from "./sidebarWindow";
import {
  clampContainerItemWindowValue,
  DOCUMENT_PENDING_STATE_JOINS_SQL,
  DOCUMENT_SYNC_STATE_COLUMNS_SQL,
  getContainerContentsContainerItemOrderBy,
  getContainerContentsContainerItemsBaseSql,
  getContainerContentsDocumentPendingStateCtes,
  getContainerItemWindowLimit,
  getOrphanedDocumentItemsBaseSql,
  listContainerContentsSqlIdBatches,
} from "./sql";
import type {
  ContainerDocumentQueries,
  ContainerDocumentQueriesRuntime,
  ContainerItemWindow,
  ListContainerItemWindowInput,
} from "./types";
import { readWindowWithTotal } from "./windowedRead";

export type {
  ContainerDocumentLinkInput,
  ContainerDocumentQueries,
  ContainerDocumentSidebarRow,
  ContainerDocumentTombstone,
  ContainerItemRow,
  ContainerItemSort,
  ContainerItemSortDirection,
  ContainerItemSortKey,
} from "./types";

async function listContainerItemWindow(
  execSql: ExecSql,
  input: ListContainerItemWindowInput,
): Promise<ContainerItemWindow> {
  await ensureContainerTables(execSql);
  await sqlDocumentsPersistence.ensureSchema(execSql);
  await ensureSqlTables(execSql, localIntentTables);

  const limit = getContainerItemWindowLimit(input.limit);
  const offset = clampContainerItemWindowValue(input.offset);
  const visibleSystemSlots = Array.from(
    new Set(input.visibleSystemSlots ?? []),
  );
  const currentOrganizationId = input.currentOrganizationId || null;
  const visibleForeignSystemContainerNames = currentOrganizationId
    ? Array.from(new Set(input.visibleForeignSystemContainerNames ?? []))
    : [];
  const orphaned = input.containerId === null;
  const bind = orphaned
    ? getOrphanedDocumentQueryBind(
        input.currentOrganizationId,
        input.accessibleOrganizationIds,
      )
    : [
        input.containerId,
        ...visibleSystemSlots,
        ...(visibleForeignSystemContainerNames.length > 0
          ? [currentOrganizationId, ...visibleForeignSystemContainerNames]
          : []),
        input.containerId,
        input.containerId,
      ];
  const baseSql = orphaned
    ? getOrphanedDocumentItemsBaseSql(input.accessibleOrganizationIds)
    : getContainerContentsContainerItemsBaseSql(
        visibleSystemSlots.length,
        visibleForeignSystemContainerNames.length,
      );
  const { rows, totalCount } = await readWindowWithTotal(execSql, {
    baseSql,
    bind,
    limit,
    offset,
    orderBySql: getContainerContentsContainerItemOrderBy(input.sort),
  });
  return {
    rows: rows.map((row) => mapContainerItemRow(input.containerId, row)),
    totalCount,
  };
}

async function queryContainerContentsDocumentSummary(
  execSql: ExecSql,
  localId: string,
  scope: { bind: ReadonlyArray<string | null>; whereSql: string },
): Promise<DocumentSummary | null> {
  await sqlDocumentsPersistence.ensureSchema(execSql);

  const rows = await execSql(
    `
      SELECT
        d.local_id AS local_id,
        d.document_id AS document_id,
        d.container_id AS container_id,
        d.document_kind AS document_kind,
        d.icon AS icon,
        ${documentAvatarColumnSql("d.local_id")},
        d.title AS title,
        d.updated_at AS updated_at,
        stored.access_state_hash AS access_state_hash,
        stored.effective_access_level AS effective_access_level
      FROM document_projection d
      LEFT JOIN documents stored
        ON stored.app_kind = 'documents'
        AND stored.local_id = d.local_id
      WHERE d.local_id = ?
      ${scope.whereSql}
      LIMIT 1
    `,
    [localId, ...scope.bind],
  );

  return mapContainerContentsDocumentSummaryRow(rows[0] ?? {});
}

function loadContainerContentsDocumentSummary(
  execSql: ExecSql,
  localId: string,
  requireHydrated: boolean,
): Promise<DocumentSummary | null> {
  return queryContainerContentsDocumentSummary(execSql, localId, {
    bind: [],
    whereSql: requireHydrated
      ? `AND ${hydratedProjectionSql("d.local_id", "documents")}`
      : "",
  });
}

function loadContainerContentsOrphanedDocumentSummary(
  execSql: ExecSql,
  localId: string,
  currentOrganizationId: string | null,
  requireHydrated: boolean,
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined,
): Promise<DocumentSummary | null> {
  return queryContainerContentsDocumentSummary(execSql, localId, {
    bind: getOrphanedDocumentQueryBind(
      currentOrganizationId,
      accessibleOrganizationIds,
    ),
    whereSql: `${requireHydrated ? `AND ${hydratedProjectionSql("d.local_id", "documents")}` : ""} AND ${getOrphanedDocumentWhereSql(
      {
        accessibleOrganizationIds,
        currentOrganizationId,
        documentIdSql: "d.document_id",
        projectionAlias: "d",
      },
    )}`,
  });
}

async function loadContainerContentsDocumentSyncState(
  execSql: ExecSql,
  localId: string,
): Promise<ContainerDocumentObjectSyncState | null> {
  await sqlDocumentsPersistence.ensureSchema(execSql);
  await ensureSqlTables(execSql, localIntentTables);

  const rows = await execSql(
    `
      WITH ${getContainerContentsDocumentPendingStateCtes()}
      SELECT
        d.document_id AS document_id,
        ${DOCUMENT_SYNC_STATE_COLUMNS_SQL}
      FROM document_projection d
      ${DOCUMENT_PENDING_STATE_JOINS_SQL}
      WHERE d.local_id = ?
      LIMIT 1
    `,
    [localId],
  );
  const [row] = rows;
  if (!row) {
    return null;
  }

  return mapContainerContentsDocumentSyncStateRow(row);
}

async function listContainerContentsLinkedContainerIdsByDocumentIds(
  execSql: ExecSql,
  documentIds: ReadonlyArray<string>,
): Promise<ReadonlyMap<string, ReadonlyArray<string>>> {
  const uniqueDocumentIds = Array.from(new Set(documentIds));
  if (uniqueDocumentIds.length === 0) {
    return new Map();
  }

  const linkedContainerIdsByDocumentId = new Map<string, string[]>();
  for (const documentId of uniqueDocumentIds) {
    linkedContainerIdsByDocumentId.set(documentId, []);
  }

  for (const documentIdBatch of listContainerContentsSqlIdBatches(
    uniqueDocumentIds,
  )) {
    const batchLinkedContainerIdsByDocumentId =
      await new DocumentContainerProjectionRepository(
        execSql,
      ).listLinkedContainerIdsByDocumentIds(documentIdBatch);
    for (const [
      documentId,
      linkedContainerIds,
    ] of batchLinkedContainerIdsByDocumentId.entries()) {
      linkedContainerIdsByDocumentId.set(
        documentId,
        Array.from(linkedContainerIds),
      );
    }
  }

  return linkedContainerIdsByDocumentId;
}

export function createContainerDocumentQueriesFromRuntime(
  runtime: ContainerDocumentQueriesRuntime,
): ContainerDocumentQueries {
  const execSql = runtime.infra.execSql;
  return {
    ...createFolderRecoveryQueries(execSql),
    async loadContainerDocumentSummary(input) {
      await sqlDocumentsPersistence.ensureSchema(execSql);
      return mapContainerContentsDocumentSummaryRow(
        (await loadLinkedDocumentSummaryRow(execSql, input)) ?? {},
      );
    },
    applyContainerDocumentTombstones(tombstones) {
      return applyPersistedContainerDocumentTombstones(
        execSql,
        tombstones,
        deleteContainerDocumentTombstonePlacementRows,
      );
    },
    hasOrphanedDocuments(input) {
      return hasOrphanedDocumentsInRecovery(execSql, input);
    },
    getRecoverySummary(input) {
      return getRecoverySummary(execSql, input);
    },
    listLocalSyncNotices(input) {
      return new LocalSyncNoticeRepository(execSql).listNotices(input);
    },
    dismissLocalSyncNotice(id) {
      return new LocalSyncNoticeRepository(execSql).dismissNotice(id);
    },
    listContainerDocumentSidebarWindow(input) {
      return listContainerDocumentSidebarWindow(execSql, input);
    },
    listContainerItemWindow(input) {
      return listContainerItemWindow(execSql, input);
    },
    loadDocumentSyncState(localId) {
      return loadContainerContentsDocumentSyncState(execSql, localId);
    },
    loadDocumentSummary(localId, options) {
      return loadContainerContentsDocumentSummary(
        execSql,
        localId,
        options?.requireHydrated ?? false,
      );
    },
    loadOrphanedDocumentSummary({
      accessibleOrganizationIds,
      currentOrganizationId,
      localId,
      requireHydrated = false,
    }) {
      return loadContainerContentsOrphanedDocumentSummary(
        execSql,
        localId,
        currentOrganizationId,
        requireHydrated,
        accessibleOrganizationIds,
      );
    },
    loadContainerDocumentWatermark(containerId) {
      return new ContainerSyncWatermarkRepository(execSql).loadWatermark(
        containerContentsSyncLane(containerId),
      );
    },
    listLinkedContainerIdsByDocumentIds(documentIds) {
      return listContainerContentsLinkedContainerIdsByDocumentIds(
        execSql,
        documentIds,
      );
    },
    listPendingDownloads() {
      return listPendingDownloads(execSql);
    },
    listPendingWrites() {
      return listPendingWrites(execSql);
    },
    retryPendingWriteItem(input) {
      return resetPendingWriteRetryState(execSql, input);
    },
    replaceDocumentLinksBatch(inputs) {
      return new DocumentContainerProjectionRepository(
        execSql,
      ).replaceDocumentLinksBatch(inputs);
    },
    async recordContainerDocumentListing(containerId, listing) {
      await new ContainerSyncWatermarkRepository(execSql).recordLaneFetch(
        containerContentsSyncLane(containerId),
        { checked: listing.settled, watermark: listing.watermark },
      );
    },
    upsertDiscoveredDocuments(inputs, assertCurrent) {
      return upsertDiscoveredDocuments(execSql, inputs, assertCurrent);
    },
  };
}
