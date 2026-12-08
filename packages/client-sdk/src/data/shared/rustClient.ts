import {
  type ClientBackupServiceClient,
  type ClientSyncServiceClient,
  createClientBackupServiceClient,
  createClientSyncServiceClient,
} from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";

let syncClient: ClientSyncServiceClient | null = null;
let backupClient: ClientBackupServiceClient | null = null;

/** Shared synchronous `ClientSyncService` client backed by `@tearleads/core`. */
export function getRustSyncClient(): ClientSyncServiceClient {
  syncClient ??= createClientSyncServiceClient(defaultCoreTransport);
  return syncClient;
}

/** Shared synchronous `ClientBackupService` client backed by `@tearleads/core`. */
export function getRustBackupClient(): ClientBackupServiceClient {
  backupClient ??= createClientBackupServiceClient(defaultCoreTransport);
  return backupClient;
}
