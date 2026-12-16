import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { SyncWatermark } from "@tearleads/validators/response";
import type { StoredDocumentKind } from "../../../data/documents/documentKinds";
import type {
  DiscoveredDocumentInput,
  DocumentListAvatar,
  DocumentSummary,
} from "../../../data/documents/documentSummary";
import type { ContainerDocumentTombstoneInput } from "../../../data/persistence/documents/documentsPersistence";
import type { LocalSyncNotice } from "../../../data/sync/syncAttention";
import type { ContainerDocumentListingRecord } from "../documentDiscovery/documentDiscoveryTypes";
import type { PendingWriteQueueItem } from "../pendingWrites/pendingWritesTypes";
import type { ContainerContentsWorkflowSqlRuntime } from "../runtime";
import type { ContainerDocumentObjectSyncState } from "../syncState";
import type { PendingDownloadQueueItem } from "./pendingDownloads";

export type { ContainerDocumentListingRecord, PendingDownloadQueueItem };

export interface RecoveryFolder {
  containerId: string;
  organizationId: string;
  name: string;
  icon: string | null;
  pendingUpdateCount: number;
  hasStructuralIntent: boolean;
  revision: string;
}

export interface RecoveryOrganizationQueryInput {
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  currentOrganizationId: string | null;
}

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

export interface ContainerDocumentLinkInput {
  containerIds: ReadonlyArray<string>;
  documentId: string;
}

export type ContainerDocumentTombstone = ContainerDocumentTombstoneInput;

export type ContainerItemSortKey = "name" | "type" | "created" | "modified";
export type ContainerItemSortDirection = "asc" | "desc";

export interface ContainerItemSort {
  direction: ContainerItemSortDirection;
  key: ContainerItemSortKey;
}

export type ContainerItemRow =
  | {
      createdAt: string | null;
      id: string;
      icon?: string | null;
      itemKind: "container";
      name: string;
      organizationId?: string | null | undefined;
      syncState: ContainerDocumentObjectSyncState;
      updatedAt: string | null;
    }
  | {
      /** Null without an avatar, or until its bytes are on this device. */
      avatar: DocumentListAvatar | null;
      containerId: string | null;
      createdAt: string | null;
      documentId: string | null;
      documentKind: StoredDocumentKind;
      icon?: string | null;
      itemKind: "document";
      localId: string;
      name: string;
      organizationId?: string | null | undefined;
      syncState: ContainerDocumentObjectSyncState;
      updatedAt: string | null;
    };

export interface ContainerItemWindow {
  rows: ReadonlyArray<ContainerItemRow>;
  totalCount: number;
}

export interface ContainerDocumentSidebarRow {
  containerId: string | null;
  documentId: string | null;
  documentKind: StoredDocumentKind;
  icon?: string | null;
  localId: string;
  organizationId?: string | null | undefined;
  syncState: ContainerDocumentObjectSyncState;
  title: string;
  updatedAt: string | null;
}

export interface ContainerDocumentSidebarWindow {
  rows: ReadonlyArray<ContainerDocumentSidebarRow>;
  totalCount: number;
}

export interface ContainerContentsDocumentRuntimeTarget {
  documentId: string | null;
  localId: string;
  /**
   * The container whose workflow runtime hosts the document store. Null for
   * a last-link orphan (docs/sync/edge-cases.md row 3): the documents
   * runtime accepts a null container scope, and the orphan's own sync pass
   * resolves its fate against the server (403 park / 404 destroy).
   */
  runtimeContainerId: string | null;
}

export type ContainerDocumentQueriesRuntime =
  ContainerContentsWorkflowSqlRuntime;

export interface ContainerDocumentPrimeStore {
  getSnapshot?: () => { ready: boolean };
  requestSync: () => void;
}

export interface ContainerDocumentProbeStore {
  requestRemoteSync: () => void;
}

export interface ContainerDocumentPrimeHost<TRuntime> {
  documentWorkflowRuntime: (containerId: string | null) => TRuntime;
  openDocumentStore: (input: {
    documentId: string | null;
    localId: string;
    runtime: TRuntime;
  }) => ContainerDocumentPrimeStore;
}

export interface ContainerDocumentProbeHost<TRuntime> {
  documentWorkflowRuntime: (containerId: string | null) => TRuntime;
  openDocumentStore: (input: {
    documentId: string | null;
    localId: string;
    runtime: TRuntime;
  }) => ContainerDocumentProbeStore;
}

export interface ContainerContentsSharedDocumentSummaries {
  documentSummaries: ReadonlyArray<DocumentSummary>;
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlyArray<string>>;
}

export interface ContainerContentsContainerSubtreeState {
  container: {
    id: string;
    parentId: string | null;
  };
}

export interface ListContainerItemWindowInput {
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

export type SetLinkedContainerIdsForDocument = (
  documentId: string,
  containerIds: ReadonlyArray<string>,
) => void;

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
    input: RecoveryOrganizationQueryInput,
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
