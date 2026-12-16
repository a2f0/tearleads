import {
  type ClientBackupServiceClient,
  type ClientPersistenceServiceClient,
  type ClientSyncServiceClient,
  createClientBackupServiceClient,
  createClientPersistenceServiceClient,
  createClientSyncServiceClient,
  ErrorCode,
  TearleadsCoreError,
} from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";

let syncClient: ClientSyncServiceClient | null = null;
let backupClient: ClientBackupServiceClient | null = null;
let persistenceClient: ClientPersistenceServiceClient | null = null;

const INVALID_ARGUMENT_PREFIX = "invalid argument: ";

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

/** Shared synchronous `ClientPersistenceService` client backed by `@tearleads/core`. */
export function getRustPersistenceClient(): ClientPersistenceServiceClient {
  persistenceClient ??=
    createClientPersistenceServiceClient(defaultCoreTransport);
  return persistenceClient;
}

/**
 * Executes a synchronous `@tearleads/core` RPC and unwraps domain validation
 * refusals (`ErrorCode.INVALID_ARGUMENT`) to plain `Error` instances carrying
 * the exact domain message.
 */
export function unwrapRustInvalidArgument<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (
      error instanceof TearleadsCoreError &&
      error.code === ErrorCode.INVALID_ARGUMENT
    ) {
      const message = error.message.startsWith(INVALID_ARGUMENT_PREFIX)
        ? error.message.slice(INVALID_ARGUMENT_PREFIX.length)
        : error.message;
      throw new Error(message, { cause: error });
    }
    throw error;
  }
}
