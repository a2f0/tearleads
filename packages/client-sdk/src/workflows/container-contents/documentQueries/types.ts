import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { SyncWatermark } from "@tearleads/validators/response";
import type { StoredDocumentKind } from "../../../data/documents/documentKindTypes";
import type {
  DiscoveredDocumentInput,
  DocumentListAvatar,
  DocumentSummary,
} from "../../../data/documents/documentSummary";
import type { LocalSyncNotice } from "../../../data/sync/syncAttention";
import type { PendingWriteQueueItem } from "../pendingWrites/pendingWritesTypes";
import type { ContainerDocumentObjectSyncState } from "../syncState";

export interface ContainerDocumentLinkInput {
  containerIds: ReadonlyArray<string>;
  documentId: string;
}

export interface ContainerDocumentTombstone {
  containerId: string;
  documentId: string;
  accessEpoch: number;
  linkedContainerIds: ReadonlyArray<string>;
  updatedAt: string;
}

export interface ContainerDocumentListingRecord {
  readonly watermark: SyncWatermark | null;
  readonly settled: boolean;
}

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

export interface ListContainerItemWindowInput {
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  containerId: string | null;
  currentOrganizationId?: string | null | undefined;
  limit: number;
  offset: number;
  sort: ContainerItemSort;
  visibleForeignSystemContainerNames?: ReadonlyArray<string> | undefined;
  visibleSystemSlots?: ReadonlyArray<ContainerSystemSlot> | undefined;
}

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
  readonly activeOrgItemCount: number;
  readonly detachedOrgItemCount: number;
  readonly noticeCount: number;
  readonly orphanedDocumentCount: number;
  readonly pendingFolderMoveCount: number;
  readonly retainedFolderCount: number;
  readonly totalCount: number;
}

interface PendingContentDownload {
  localId: string;
  documentId: string;
  objectKind: "document" | "container";
  title: string | null;
  reason: "initial" | "continuation";
  lastError: string | null;
}

interface PendingAttachmentDownload {
  localId: string;
  documentId: string;
  objectKind: "attachment";
  title: string;
  reason: "initial";
  lastError: string | null;
  slotId: string;
  fileName: string;
}

export type PendingDownloadQueueItem =
  PendingContentDownload | PendingAttachmentDownload;

export type SetLinkedContainerIdsForDocument = (
  documentId: string,
  containerIds: ReadonlyArray<string>,
) => void;

export interface ContainerDocumentQueries {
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
  /**
   * Lists unflushed local writes across organizations. Pass
   * `{ withLeavers: true }` only for views that display why a folder move is
   * held back (for example, the write queue); omitting it defaults to `false`
   * so status indicators and contact checks skip that extra scan and receive
   * `leaver: null`.
   */
  listPendingWrites(options?: {
    readonly withLeavers?: boolean;
  }): Promise<ReadonlyArray<PendingWriteQueueItem>>;
  confirmHeldPlace(input: {
    readonly heldPath: string;
    readonly localId: string;
    readonly objectKind: PendingWriteQueueItem["objectKind"];
  }): Promise<boolean>;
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
