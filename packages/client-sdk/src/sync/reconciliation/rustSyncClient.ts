import {
  type ClientSyncServiceClient,
  createClientSyncServiceClient,
} from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";

let reconciliationSyncClient: ClientSyncServiceClient | null = null;

/** Shared synchronous `ClientSyncService` client for reconciliation machines. */
export function getReconciliationSyncClient(): ClientSyncServiceClient {
  reconciliationSyncClient ??=
    createClientSyncServiceClient(defaultCoreTransport);
  return reconciliationSyncClient;
}
