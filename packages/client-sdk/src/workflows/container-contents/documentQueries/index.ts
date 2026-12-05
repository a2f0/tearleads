import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { SyncWatermark } from "@tearleads/validators/response";
import type {
  DiscoveredDocumentInput,
  DocumentSummary,
} from "../../../data/documents/documentSummary";
import { ensureContainerTables } from "../../../data/persistence/container-contents/containerPersistence";
import {
  ContainerSyncWatermarkRepository,
  containerContentsSyncLane,
} from "../../../data/persistence/container-contents/containerSyncWatermarkPersistence";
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
import type { LocalSyncNotice } from "../../../data/sync/syncAttention";
import type { ContainerDocumentListingRecord } from "../documentDiscovery/documentDiscoveryTypes";
import {
  listPendingWrites,
  type PendingWriteQueueItem,
  resetPendingWriteRetryState,
} from "../pendingWrites";
import {
  createFolderRecoveryQueries,
  type RecoveryFolder,
  type RecoveryOrganizationQueryInput,
} from "../recovery/folderRecovery";
import {
  getRecoverySummary,
  hasOrphanedDocumentsInRecovery,
  type RecoverySummary,
} from "../recovery/recoverySummary";
import type { ContainerDocumentObjectSyncState } from "../syncState";
import { hydratedProjectionSql } from "./hydrationSql";
import {
  getOrphanedDocumentQueryBind,
  getOrphanedDocumentWhereSql,
} from "./orphanedDocumentSql";
import {
  listPendingDownloads,
  type PendingDownloadQueueItem,
} from "./pendingDownloads";
import {
  mapContainerContentsDocumentSummaryRow,
  mapContainerContentsDocumentSyncStateRow,
  mapContainerItemRow,
  readContainerContentsContainerItemCount,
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
  ContainerDocumentLinkInput,
  ContainerDocumentQueriesRuntime,
  ContainerDocumentSidebarWindow,
  ContainerDocumentTombstone,
  ContainerItemSort,
  ContainerItemWindow,
} from "./types";

export type {
  ContainerDocumentLinkInput,
  ContainerDocumentSidebarRow,
  ContainerDocumentTombstone,
  ContainerItemRow,
  ContainerItemSort,
  ContainerItemSortDirection,
  ContainerItemSortKey,
} from "./types";

export type { RecoveryFolder, RecoveryOrganizationQueryInput, RecoverySummary };

interface ListContainerItemWindowInput {
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  /** Null selects the virtual orphaned-documents recovery collection. */
  containerId: string | null;
  currentOrganizationId?: string | null | undefined;
  limit: number;
  offset: number;
  sort: ContainerItemSort;
  visibleForeignSystemContainerNames?: ReadonlyArray<string> | undefined;
  visibleSystemSlots?: ReadonlyArray<ContainerSystemSlot> | undefined;
}

export interface ContainerDocumentQueries {
  /** Read a hydrated linked document by cross-device identity, never a local id. */
  loadContainerDocumentSummary(input: {
    containerId: string;
    documentId: string;
  }): Promise<DocumentSummary | null>;
  listRecoveryFolderMoveIds(
    input: RecoveryOrganizationQueryInput,
  ): Promise<string[]>;
  listRecoveryFolders(
    input: RecoveryOrganizationQueryInput,
  ): Promise<RecoveryFolder[]>;
  getRecoverySummary(
    input: RecoveryOrganizationQueryInput,
  ): Promise<RecoverySummary>;
  listLocalSyncNotices(
    input?: RecoveryOrganizationQueryInput,
  ): Promise<ReadonlyArray<LocalSyncNotice>>;
  dismissLocalSyncNotice(id: string): Promise<boolean>;
  discardRecoveryFolder(
    input: Pick<RecoveryFolder, "containerId" | "organizationId" | "revision">,
  ): Promise<boolean>;
  applyContainerDocumentTombstones(
    tombstones: ReadonlyArray<ContainerDocumentTombstone>,
  ): Promise<ReadonlyArray<DocumentSummary>>;
  hasOrphanedDocuments(input: RecoveryOrganizationQueryInput): Promise<boolean>;
  listContainerDocumentSidebarWindow(input: {
    accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
    /** Null selects the virtual orphaned-documents recovery collection. */
    containerId: string | null;
    currentOrganizationId?: string | null | undefined;
    documentKind?: string | undefined;
    limit: number;
    offset: number;
  }): Promise<ContainerDocumentSidebarWindow>;
  listContainerItemWindow(
    input: ListContainerItemWindowInput,
  ): Promise<ContainerItemWindow>;
  loadDocumentSyncState(
    localId: string,
  ): Promise<ContainerDocumentObjectSyncState | null>;
  loadDocumentSummary(
    localId: string,
    options?: { requireHydrated?: boolean },
  ): Promise<DocumentSummary | null>;
  loadOrphanedDocumentSummary(input: {
    accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
    requireHydrated?: boolean;
    currentOrganizationId: string | null;
    localId: string;
  }): Promise<DocumentSummary | null>;
  loadContainerDocumentWatermark(
    containerId: string,
  ): Promise<SyncWatermark | null>;
  listLinkedContainerIdsByDocumentIds(
    documentIds: ReadonlyArray<string>,
  ): Promise<ReadonlyMap<string, ReadonlyArray<string>>>;
  listPendingDownloads(): Promise<ReadonlyArray<PendingDownloadQueueItem>>;
  listPendingWrites(): Promise<ReadonlyArray<PendingWriteQueueItem>>;
  retryPendingWriteItem(input: {
    localId: string;
    namespace: string | null;
    objectKind: PendingWriteQueueItem["objectKind"];
  }): Promise<void>;
  replaceDocumentLinksBatch(
    inputs: ReadonlyArray<ContainerDocumentLinkInput>,
  ): Promise<void>;
  recordContainerDocumentListing(
    containerId: string,
    listing: ContainerDocumentListingRecord,
  ): Promise<void>;
  upsertDiscoveredDocuments(
    inputs: ReadonlyArray<DiscoveredDocumentInput>,
    assertCurrent?: () => void,
  ): Promise<ReadonlyArray<DocumentSummary>>;
}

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
  const countRows = await execSql(
    `SELECT COUNT(*) AS total_count FROM (${baseSql})`,
    bind,
  );
  const totalCount = readContainerContentsContainerItemCount(
    countRows[0] ?? {},
  );

  if (limit === 0 || offset >= totalCount) {
    return { rows: [], totalCount };
  }

  const rows = await execSql(
    `${baseSql} ORDER BY ${getContainerContentsContainerItemOrderBy(input.sort)} LIMIT ? OFFSET ?`,
    [...bind, limit, offset],
  );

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
