import {
  createEngineBillingServiceClient,
  type EngineBillingServiceClient,
} from "./generated/tearleads/engine/billing/v1/billing_client";
import {
  createEngineBackupServiceClient,
  type EngineBackupServiceClient,
} from "./generated/tearleads/engine/v1/backup_client";
import {
  createEngineBlobServiceClient,
  type EngineBlobServiceClient,
} from "./generated/tearleads/engine/v1/blobs_client";
import {
  createEngineSliceServiceClient,
  type EngineSliceServiceClient,
} from "./generated/tearleads/engine/v1/slices_client";
import {
  createEngineSystemServiceClient,
  type EngineSystemServiceClient,
} from "./generated/tearleads/engine/v1/system_client";
import {
  createEngineThumbnailServiceClient,
  type EngineThumbnailServiceClient,
} from "./generated/tearleads/engine/v1/thumbnails_client";
import type { CoreWasmTransport } from "./transport";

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
export { BlobThumbnailStatus } from "./generated/tearleads/engine/v1/thumbnails_pb";

/**
 * Creates stateful `tearleads.engine.*` Protobuf service clients over a single
 * stateful engine `CoreWasmTransport` (never the stateless `tearleads-wasm`
 * transport).
 */
export function createEngineProtoClients(transport: CoreWasmTransport): {
  readonly backup: EngineBackupServiceClient;
  readonly billing: EngineBillingServiceClient;
  readonly blobs: EngineBlobServiceClient;
  readonly slices: EngineSliceServiceClient;
  readonly system: EngineSystemServiceClient;
  readonly thumbnails: EngineThumbnailServiceClient;
} {
  return Object.freeze({
    backup: createEngineBackupServiceClient(transport),
    billing: createEngineBillingServiceClient(transport),
    blobs: createEngineBlobServiceClient(transport),
    slices: createEngineSliceServiceClient(transport),
    system: createEngineSystemServiceClient(transport),
    thumbnails: createEngineThumbnailServiceClient(transport),
  });
}

/**
 * Typed Protobuf client bundle for stateful `tearleads.engine.*` services
 * bound to either `EngineWasmHost.protoTransport()` (`tearleads-engine-wasm`)
 * or `NativeEngineHost.protoTransport()` (`tearleads-native`).
 */
export type EngineProtoClients = ReturnType<typeof createEngineProtoClients>;
