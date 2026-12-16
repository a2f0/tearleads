import {
  createAsyncEngineBillingServiceClient,
  createEngineBillingServiceClient,
} from "./generated/tearleads/engine/billing/v1/billing_client";
import {
  createAsyncEngineBackupServiceClient,
  createEngineBackupServiceClient,
} from "./generated/tearleads/engine/v1/backup_client";
import {
  createAsyncEngineBlobServiceClient,
  createEngineBlobServiceClient,
} from "./generated/tearleads/engine/v1/blobs_client";
import {
  createAsyncEngineContainerServiceClient,
  createEngineContainerServiceClient,
} from "./generated/tearleads/engine/v1/containers_client";
import {
  createAsyncEngineDocumentServiceClient,
  createEngineDocumentServiceClient,
} from "./generated/tearleads/engine/v1/documents_client";
import {
  createAsyncEngineOrgServiceClient,
  createEngineOrgServiceClient,
} from "./generated/tearleads/engine/v1/org_client";
import {
  createAsyncEngineQueryServiceClient,
  createEngineQueryServiceClient,
} from "./generated/tearleads/engine/v1/queries_client";
import {
  createAsyncEngineRemoteWorkflowServiceClient,
  createEngineRemoteWorkflowServiceClient,
} from "./generated/tearleads/engine/v1/remote_client";
import {
  createAsyncEngineDocumentSessionServiceClient,
  createEngineDocumentSessionServiceClient,
} from "./generated/tearleads/engine/v1/sessions_client";
import {
  createAsyncEngineSliceServiceClient,
  createEngineSliceServiceClient,
} from "./generated/tearleads/engine/v1/slices_client";
import {
  createAsyncEngineSyncServiceClient,
  createEngineSyncServiceClient,
} from "./generated/tearleads/engine/v1/sync_client";
import {
  createAsyncEngineSystemServiceClient,
  createEngineSystemServiceClient,
} from "./generated/tearleads/engine/v1/system_client";
import {
  createAsyncEngineThumbnailServiceClient,
  createEngineThumbnailServiceClient,
} from "./generated/tearleads/engine/v1/thumbnails_client";
import {
  createAsyncEngineVfsServiceClient,
  createEngineVfsServiceClient,
} from "./generated/tearleads/engine/v1/vfs_client";
import type { CoreAsyncTransport, CoreWasmTransport } from "./transport";

export {
  OrganizationBillingPhaseKind,
  OrganizationBillingStatus,
  OrganizationBillingSubscriptionSource,
} from "./generated/tearleads/engine/billing/v1/billing_pb";
export {
  BlobInfoAttachmentKind,
  BlobInfoSortDirection,
  BlobInfoSortKey,
} from "./generated/tearleads/engine/v1/blobs_pb";
export {
  ContainerSyncState,
  ContainerTombstoneReason,
} from "./generated/tearleads/engine/v1/containers_pb";
export {
  AuthoredPrincipalMutationKind,
  IdentityPinProvenance,
  OrgDeviceDocumentUsageCategory,
  UnreadablePolicyJournalReason,
} from "./generated/tearleads/engine/v1/org_pb";
export {
  ListAllDocumentsSort,
  PendingDownloadObjectKind,
  PendingDownloadReason,
  QueryScopeKind,
  SearchItemKind,
  SearchSortDirection,
  SearchSortKey,
} from "./generated/tearleads/engine/v1/queries_pb";
export {
  DocumentSessionAction,
  DocumentSessionCommitMode,
  DocumentSessionWriteAccess,
  TextSpliceEncoding,
} from "./generated/tearleads/engine/v1/sessions_pb";
export {
  RealtimeState,
  RemoteWorkflowKind,
  SyncHttpMethod,
  SyncLifecycle,
} from "./generated/tearleads/engine/v1/sync_types_pb";
export { BlobThumbnailStatus } from "./generated/tearleads/engine/v1/thumbnails_pb";
export { VfsEntryKind } from "./generated/tearleads/engine/v1/vfs_pb";

/**
 * Creates stateful `tearleads.engine.*` Protobuf service clients over a single
 * stateful engine `CoreWasmTransport` (never the stateless `tearleads-wasm`
 * transport).
 */
export function createEngineProtoClients(transport: CoreWasmTransport) {
  return Object.freeze({
    backup: createEngineBackupServiceClient(transport),
    billing: createEngineBillingServiceClient(transport),
    blobs: createEngineBlobServiceClient(transport),
    containers: createEngineContainerServiceClient(transport),
    documents: createEngineDocumentServiceClient(transport),
    org: createEngineOrgServiceClient(transport),
    queries: createEngineQueryServiceClient(transport),
    remote: createEngineRemoteWorkflowServiceClient(transport),
    sessions: createEngineDocumentSessionServiceClient(transport),
    slices: createEngineSliceServiceClient(transport),
    sync: createEngineSyncServiceClient(transport),
    system: createEngineSystemServiceClient(transport),
    thumbnails: createEngineThumbnailServiceClient(transport),
    vfs: createEngineVfsServiceClient(transport),
  });
}

/**
 * Typed Protobuf client bundle for stateful `tearleads.engine.*` services
 * bound to either `EngineWasmHost.protoTransport()` (`tearleads-engine-wasm`)
 * or `NativeEngineHost.protoTransport()` (`tearleads-native`).
 */
export type EngineProtoClients = ReturnType<typeof createEngineProtoClients>;

/**
 * Creates async stateful `tearleads.engine.*` Protobuf service clients over
 * any remote {@link CoreAsyncTransport} (Electrobun loopback bridge, Capacitor
 * native plugin bridge, or other out-of-process transport).
 */
export function createAsyncEngineProtoClients(transport: CoreAsyncTransport) {
  return Object.freeze({
    backup: createAsyncEngineBackupServiceClient(transport),
    billing: createAsyncEngineBillingServiceClient(transport),
    blobs: createAsyncEngineBlobServiceClient(transport),
    containers: createAsyncEngineContainerServiceClient(transport),
    documents: createAsyncEngineDocumentServiceClient(transport),
    org: createAsyncEngineOrgServiceClient(transport),
    queries: createAsyncEngineQueryServiceClient(transport),
    remote: createAsyncEngineRemoteWorkflowServiceClient(transport),
    sessions: createAsyncEngineDocumentSessionServiceClient(transport),
    slices: createAsyncEngineSliceServiceClient(transport),
    sync: createAsyncEngineSyncServiceClient(transport),
    system: createAsyncEngineSystemServiceClient(transport),
    thumbnails: createAsyncEngineThumbnailServiceClient(transport),
    vfs: createAsyncEngineVfsServiceClient(transport),
  });
}

/** Async Protobuf client bundle for remote stateful `tearleads.engine.*` hosts. */
export type AsyncEngineProtoClients = ReturnType<
  typeof createAsyncEngineProtoClients
>;
