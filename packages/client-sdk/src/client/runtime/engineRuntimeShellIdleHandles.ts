import { DEFAULT_DOCUMENT_KIND } from "../../data/documents/documentConstants";
import type { DocumentSummary } from "../../data/documents/documentSummary";
import type {
  ContainerContentsSnapshot,
  ContainerContentsStore,
} from "../../stores/container-contents";
import type { DocumentSnapshot, DocumentStore } from "../../stores/documents";
import type {
  LocalProjectionSnapshot,
  LocalProjectionView,
} from "../../stores/local-projection";
import type { ReconciliationService } from "../../sync/reconciliation";
import type {
  ContainerDocumentQueries,
  RecoverySummary,
} from "../../workflows/container-contents/documentQueries";
import type { ContainerContentsWorkflowRuntime } from "../../workflows/container-contents/runtime";
import type { DocumentsWorkflowRuntime } from "../../workflows/documents";
import type { ContainerDocumentLinks } from "../containerContents";
import type {
  DeviceFirstContainerContents,
  DocumentIndexes,
  DocumentIndexesSnapshot,
} from "../deviceFirst";
import type { OpenDocumentInput } from "../documents";

const NOOP = (): void => undefined;
const NOOP_UNSUBSCRIBE = (): (() => void) => NOOP;
const RESOLVE_VOID = async (): Promise<void> => undefined;
const RESOLVE_FALSE = async (): Promise<boolean> => false;
const RESOLVE_NULL = async (): Promise<null> => null;
const RESOLVE_EMPTY_ARRAY = async <T>(): Promise<T[]> => [];
const EMPTY_RECOVERY_SUMMARY: RecoverySummary = {
  activeOrgItemCount: 0,
  detachedOrgItemCount: 0,
  noticeCount: 0,
  orphanedDocumentCount: 0,
  pendingFolderMoveCount: 0,
  retainedFolderCount: 0,
  totalCount: 0,
};

const EMPTY_CONTAINER_CONTENTS_SNAPSHOT: ContainerContentsSnapshot = {
  nodes: [],
  ready: false,
};

const EMPTY_DOCUMENT_SUMMARIES_BY_CONTAINER: ReadonlyMap<
  string,
  ReadonlyArray<DocumentSummary>
> = new Map();

const EMPTY_LINKED_CONTAINERS_BY_DOCUMENT: ReadonlyMap<
  string,
  ReadonlyArray<string>
> = new Map();

const EMPTY_LOCAL_PROJECTION_SNAPSHOT: LocalProjectionSnapshot = {
  containers: [],
  documentSummariesByContainerId: EMPTY_DOCUMENT_SUMMARIES_BY_CONTAINER,
  linkedContainerIdsByDocumentId: EMPTY_LINKED_CONTAINERS_BY_DOCUMENT,
  ready: false,
};

const IDLE_DOCUMENT_INDEXES_SNAPSHOT: DocumentIndexesSnapshot = {
  calendar: { revision: 0, state: { status: "idle" } },
  search: { revision: 0, state: { status: "idle" } },
};

/**
 * Lightweight zero-Loro, zero-SQLite read-only `DocumentStore` returned by
 * `createEngineRuntimeShell().documents.open()` while `EngineProvider` has not
 * opened yet or after it closes. Keeps mounted React trees crash-free across
 * startup and lock/close transitions without bundling legacy TS CRDT stores.
 */
export function createIdleDocumentStore(
  input?: OpenDocumentInput | undefined,
): DocumentStore {
  const snapshot: DocumentSnapshot = {
    attachments: [],
    attachmentStatusBySlotId: {},
    attachmentStorageKeyBySlotId: {},
    canAttach: false,
    canWrite: false,
    currentAuthorId: null,
    documentId: input?.documentId ?? null,
    documentKind: input?.initialDocumentKind ?? DEFAULT_DOCUMENT_KIND,
    effectiveAccessLevel: "read",
    fieldValidationIssues: [],
    icon: null,
    ready: false,
    rows: [],
    structuredFields: {},
    syncing: false,
    text: "",
    title: "",
  };
  return {
    addRow: RESOLVE_NULL,
    attachFiles: NOOP,
    checkHeldAttachments: RESOLVE_VOID,
    discardLocalState: RESOLVE_FALSE,
    ensureInitialized: RESOLVE_FALSE,
    getSnapshot: () => snapshot,
    hasQueuedWrites: () => false,
    hasUnsavedLocalEdits: () => false,
    relink: RESOLVE_NULL,
    removeAttachment: NOOP,
    removeRow: RESOLVE_VOID,
    replaceAttachment: RESOLVE_VOID,
    requestRemoteSync: NOOP,
    requestRemoteSyncAndWait: RESOLVE_FALSE,
    requestSync: NOOP,
    restoreContent: RESOLVE_FALSE,
    setIcon: RESOLVE_FALSE,
    setStructuredFields: RESOLVE_VOID,
    setText: RESOLVE_VOID,
    subscribe: NOOP_UNSUBSCRIBE,
    updateRowFields: RESOLVE_VOID,
    updateRuntime: NOOP,
  };
}

/**
 * Lightweight zero-Loro, zero-SQLite idle `DeviceFirstContainerContents`
 * returned by `createEngineRuntimeShell().deviceFirst.open()` while
 * `EngineProvider` is opening or closed.
 */
export function createIdleDeviceFirstContainerContents(): DeviceFirstContainerContents {
  const containerStore: ContainerContentsStore = {
    cancelContainerMove: RESOLVE_FALSE,
    crawlTreeForCatchUp: RESOLVE_FALSE,
    createChild: RESOLVE_NULL,
    deleteContainer: RESOLVE_FALSE,
    discardBlockedContainerCreate: RESOLVE_FALSE,
    emptyTrash: RESOLVE_FALSE,
    ensureSystemContainer: RESOLVE_NULL,
    getCachedContainerWriterProjection: () => null,
    getSnapshot: () => EMPTY_CONTAINER_CONTENTS_SNAPSHOT,
    moveContainer: RESOLVE_NULL,
    prepareGroupRewrap: RESOLVE_NULL,
    purgeContainer: RESOLVE_FALSE,
    refresh: RESOLVE_FALSE,
    refreshLocalContainers: RESOLVE_VOID,
    refreshRootLane: RESOLVE_FALSE,
    renameContainer: RESOLVE_NULL,
    requestSync: NOOP,
    reslotLocalSystemContainer: RESOLVE_NULL,
    setContainerIcon: RESOLVE_NULL,
    setContainerPrimaryDocument: RESOLVE_NULL,
    shareWithGroup: RESOLVE_FALSE,
    shareWithUser: RESOLVE_FALSE,
    subscribe: NOOP_UNSUBSCRIBE,
    updateRuntime: NOOP,
  };

  const view: LocalProjectionView = {
    getSnapshot: () => EMPTY_LOCAL_PROJECTION_SNAPSHOT,
    setActiveContainer: NOOP,
    subscribe: NOOP_UNSUBSCRIBE,
    updateRuntime: NOOP,
  };

  const documentIndexes: DocumentIndexes = {
    getSnapshot: () => IDLE_DOCUMENT_INDEXES_SNAPSHOT,
    requestRefresh: NOOP,
    retain: NOOP_UNSUBSCRIBE,
    subscribe: NOOP_UNSUBSCRIBE,
  };

  const reconciler: ReconciliationService = {
    catchUpNow: RESOLVE_VOID,
    enqueueContainer: NOOP,
    enqueueIdleBackfill: NOOP,
    reconcileAcknowledgedConnection: RESOLVE_VOID,
    reconcileNow: RESOLVE_VOID,
    reconcileRootContainersNow: RESOLVE_VOID,
    resetDiscovered: NOOP,
    resumeOwedDiscovery: NOOP,
    setActiveContainer: NOOP,
    start: NOOP,
    stop: NOOP,
  };

  return {
    containerStore,
    documentIndexes,
    reconciler,
    view,
  };
}

/**
 * Lightweight zero-Loro, zero-SQLite idle `ContainerDocumentQueries` returned
 * by `createEngineRuntimeShell().containerContents.documentQueries()` while
 * `EngineProvider` is opening or closed.
 */
export function createIdleContainerDocumentQueries(): ContainerDocumentQueries {
  return {
    applyContainerDocumentTombstones: RESOLVE_EMPTY_ARRAY,
    discardRecoveryFolder: RESOLVE_FALSE,
    dismissLocalSyncNotice: RESOLVE_FALSE,
    getRecoverySummary: async () => EMPTY_RECOVERY_SUMMARY,
    hasOrphanedDocuments: RESOLVE_FALSE,
    listContainerDocumentSidebarWindow: async () => ({
      rows: [],
      totalCount: 0,
    }),
    listContainerItemWindow: async () => ({
      rows: [],
      totalCount: 0,
    }),
    listLinkedContainerIdsByDocumentIds: async () =>
      EMPTY_LINKED_CONTAINERS_BY_DOCUMENT,
    listLocalSyncNotices: RESOLVE_EMPTY_ARRAY,
    listPendingDownloads: RESOLVE_EMPTY_ARRAY,
    listPendingWrites: RESOLVE_EMPTY_ARRAY,
    listRecoveryFolderMoveIds: RESOLVE_EMPTY_ARRAY,
    listRecoveryFolders: RESOLVE_EMPTY_ARRAY,
    loadContainerDocumentSummary: RESOLVE_NULL,
    loadContainerDocumentWatermark: RESOLVE_NULL,
    loadDocumentSummary: RESOLVE_NULL,
    loadDocumentSyncState: RESOLVE_NULL,
    loadOrphanedDocumentSummary: RESOLVE_NULL,
    recordContainerDocumentListing: RESOLVE_VOID,
    replaceDocumentLinksBatch: RESOLVE_VOID,
    retryPendingWriteItem: RESOLVE_VOID,
    upsertDiscoveredDocuments: RESOLVE_EMPTY_ARRAY,
  };
}

/**
 * Lightweight zero-Loro, zero-SQLite idle `ContainerDocumentLinks` returned
 * by `createEngineRuntimeShell().containerContents.documentLinks()` while
 * `EngineProvider` is opening or closed.
 */
export function createIdleContainerDocumentLinks(
  runtime: ContainerContentsWorkflowRuntime,
  documentRuntime: (containerId: string | null) => DocumentsWorkflowRuntime,
): ContainerDocumentLinks {
  return {
    ...runtime,
    canMutateDocumentLinks: false,
    canMutateUnsyncedDocumentLinks: false,
    cancelDocumentMove: async () => ({ cancelled: false }),
    copyDocumentToContainer: RESOLVE_NULL,
    discardLocalOnlyDocument: RESOLVE_FALSE,
    discardOrphanedDocument: RESOLVE_FALSE,
    documentRuntime,
    linkDocumentToContainer: RESOLVE_NULL,
    moveDocumentToContainer: async () => ({ linksChanged: false, note: null }),
    openDocument: (input) => createIdleDocumentStore(input),
    purgeDocument: RESOLVE_NULL,
    resolveProjectionUserKey: RESOLVE_NULL,
    setActiveDocumentContainer: RESOLVE_NULL,
    unlinkDocumentFromContainer: RESOLVE_NULL,
  };
}
