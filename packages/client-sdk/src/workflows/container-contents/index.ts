export { DocumentContainerProjectionRepository } from "../../data/persistence/container-contents/documentContainerProjectionPersistence";
export {
  didRegainSyncPrerequisites,
  isDatabaseUnavailableError,
} from "../../data/sync/syncCoordinator";
export {
  type DocumentAttributionRangesInput,
  type DocumentAttributionRangesPage,
  loadDocumentAttributionRanges,
} from "./attribution/documentAttributionRanges";
export {
  type CalendarItemRow,
  type CalendarQueryScope,
  type CalendarSearchResultRow,
  type CalendarSourceRow,
  type ListCalendarSourcesInput,
  type ListCalendarSourcesResult,
  listLocalCalendarSources,
  type QueryCalendarItemsInput,
  type QueryCalendarItemsResult,
  queryLocalCalendarItems,
  type SearchCalendarItemsInput,
  type SearchCalendarItemsResult,
  searchLocalCalendarItems,
} from "./calendar";
export { deriveSystemContainerId } from "./container-state/create/createChild";
export type { ContainerContentsOrganizationHost } from "./container-state/organizationHost";
export {
  type ContainerSyncWatermarkLane,
  ContainerSyncWatermarkRepository,
  createContainerContentsSyncLane,
  createContainerParentSyncLane,
  defaultContainerContentsPersistence,
} from "./containerPersistence";
export type { ContainerDocumentListingRecord } from "./documentDiscovery/documentDiscoveryTypes";
export {
  type CancelDocumentMoveResult,
  cancelDocumentMove,
} from "./documentMove/cancelDocumentMove";
export {
  type ContainerDocumentLinkInput,
  type ContainerDocumentQueries,
  type ContainerDocumentSidebarRow,
  type ContainerDocumentTombstone,
  type ContainerItemRow,
  type ContainerItemSort,
  type ContainerItemSortDirection,
  type ContainerItemSortKey,
  createContainerDocumentQueriesFromRuntime,
} from "./documentQueries";
export {
  activateDocumentLink,
  addDocumentLink,
  canMutateDocumentLink,
  canMutateLocalDocumentLink,
  type DocumentStructuralMutationHost,
  type MergeDocumentSummary,
  moveDocumentLink,
  moveLocalDocumentLink,
  removeDocumentLink,
  type SetLinkedContainerIdsForDocument,
} from "./documentQueries/documentStructure";
export type { PendingDownloadQueueItem } from "./documentQueries/pendingDownloads";
export {
  type BlobInfo,
  type BlobInfoAttachmentKind,
  type BlobInfoDocumentReference,
  type BlobInfoInput,
  type BlobInfoList,
  type BlobInfoSort,
  type BlobInfoSortDirection,
  type BlobInfoSortKey,
  listBlobInfo,
} from "./info/blobInfo";
export {
  type ContainerInfo,
  type ContainerInfoGrant,
  type ContainerInfoGrantRow,
  type ContainerInfoPathEntry,
  type ContainerInfoRemoteMode,
  type ContainerInfoSecurityDetails,
  type ContainerShareAccessLevel,
  loadContainerInfo,
} from "./info/containerInfo";
export {
  type DocumentInfo,
  type DocumentInfoAttachment,
  type DocumentInfoAuthorizingContainerPath,
  type DocumentInfoLocalDetails,
  type DocumentInfoRemoteAttachmentBinding,
  type DocumentInfoRemoteDetails,
  type DocumentInfoRemoteMode,
  loadDocumentInfo,
} from "./info/documentInfo";
export {
  type ContainerMetadataPatch,
  hasContainerMetadataDocumentUpdateEvent,
  persistContainerMetadataStateFromRuntime,
  renameContainerMetadataStateFromRuntime,
  syncContainerMetadataState,
} from "./metadata";
export {
  type ContainerMetadataDocument,
  createInitializedContainerMetadataDocument,
  getDefaultContainerName,
  readContainerMetadataValue,
  writeContainerMetadataValue,
} from "./metadata/containerMetadataDocument";
export {
  listPendingWrites,
  type PendingWriteQueueItem,
  type PendingWriteQueueItemStatus,
  type PendingWriteQueueObjectKind,
  type PendingWriteQueueOperation,
  type PendingWriteQueueOperationKind,
  type PendingWriteQueueOperationStatus,
} from "./pendingWrites";
export {
  type ContainerContentsProjectionUserKeyResolver,
  createContainerContentsDocumentProjectionUserKeyResolver,
  createContainerContentsProjectionUserKeyResolver,
  didContainerContentsProjectionKeyRuntimeChange,
} from "./projectionKeys";
export {
  type CopyDocumentToContainerHost,
  type CopyDocumentToContainerInput,
  type CopyDocumentToContainerResult,
  copyDocumentToContainer,
} from "./recovery/copyDocumentToContainer";
export type {
  RecoveryFolder,
  RecoveryOrganizationQueryInput,
} from "./recovery/folderRecovery";
export type { RecoverySummary } from "./recovery/recoverySummary";
export {
  type ContainerContentsRootAdopter,
  type ContainerContentsRootAdoptionInput,
  type ContainerContentsStoreWorkflowRuntime,
  type ContainerContentsWorkflowRuntime,
  type ContainerContentsWorkflowRuntimeAuth,
  type ContainerContentsWorkflowRuntimeCrypto,
  type ContainerContentsWorkflowRuntimeGroups,
  type ContainerContentsWorkflowRuntimeInfra,
  type ContainerContentsWorkflowRuntimeInput,
  type ContainerContentsWorkflowRuntimeInputGroups,
  type ContainerContentsWorkflowRuntimeSnapshot,
  type ContainerContentsWorkflowRuntimeState,
  type ContainerContentsWorkflowRuntimeUtil,
  createContainerContentsDocumentsRuntime,
  createContainerContentsStoreWorkflowRuntime,
  createContainerContentsStoreWorkflowRuntimeFromSnapshot,
  createContainerContentsWorkflowRuntime,
  createContainerContentsWorkflowRuntimeFromSnapshot,
} from "./runtime";
export {
  type DocumentSearchContainerRow,
  type DocumentSearchDocumentRow,
  type DocumentSearchInput,
  type DocumentSearchItemKind,
  type DocumentSearchMatchField,
  type DocumentSearchResult,
  type DocumentSearchResultRow,
  type DocumentSearchScope,
  type DocumentSearchSnippet,
  type DocumentSearchSnippetSegment,
  type DocumentSearchSort,
  type DocumentSearchSortDirection,
  type DocumentSearchSortKey,
  ensureContainerSearchSchema,
  searchLocalDocuments,
  syncContainerSearchIndex,
} from "./search";
export type {
  ContainerDocumentObjectSyncState,
  ContainerDocumentObjectSyncStatus,
} from "./syncState";
export {
  createContainerDocumentObjectSyncState,
  syncedContainerDocumentObjectSyncState,
} from "./syncState";
export {
  type ContainerSystemSlotDefinition,
  deriveContainerSystemSlot,
} from "./systemSlot";
export {
  purgeLocalContainerDocument,
  purgeRemoteContainerDocument,
} from "./tombstones/documentPurge";

export { createDocumentHeadLinkSetLoader } from "./tombstones/documentTombstoneEvidence";
