import {
  type ClientSyncServiceClient,
  createClientSyncServiceClient,
} from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";

let syncClient: ClientSyncServiceClient | null = null;

/** Shared synchronous `ClientSyncService` client backed by `@tearleads/core`. */
export function getRustSyncClient(): ClientSyncServiceClient {
  syncClient ??= createClientSyncServiceClient(defaultCoreTransport);
  return syncClient;
}
