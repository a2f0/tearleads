import type {
  DatabaseWorkerClient,
  WorkerLike,
} from "@tearleads/sqlite-worker/client";
import {
  type CreateModuleDatabaseRuntimeOptions,
  createDatabaseRuntime,
  type DatabaseRuntime,
  type ModuleWorkerConstructor,
  type ModuleWorkerLike,
} from "@tearleads/sqlite-worker/runtime";

export type SQLiteWorkerClient = DatabaseWorkerClient;
export type CreateSQLiteRuntimeOptions = CreateModuleDatabaseRuntimeOptions;
export type SQLiteRuntime = DatabaseRuntime;
export type SQLiteModuleWorkerConstructor = ModuleWorkerConstructor;
export type SQLiteModuleWorkerLike = ModuleWorkerLike;
export interface SQLiteRuntimeWorker extends WorkerLike {
  terminate(): void;
}

export {
  createModuleDatabaseRuntime as createSQLiteRuntime,
  DatabaseConnectionLostError,
  isDatabaseConnectionLostError,
} from "@tearleads/sqlite-worker/runtime";

export function createSQLiteRuntimeFromWorker(
  worker: SQLiteRuntimeWorker,
): SQLiteRuntime {
  return createDatabaseRuntime(worker);
}

export { purgeOpfsSqliteDatabase } from "@tearleads/sqlite-worker/purge-opfs-database";
export type { DatabasePersistenceMode } from "@tearleads/sqlite-worker/types";
export {
  type WipeOpfsStorageResult,
  wipeOpfsStorage,
} from "@tearleads/sqlite-worker/wipe-opfs-storage";
export {
  classifyDatabaseFailure,
  DATABASE_BUSY_RUN_LIMIT,
  type DatabaseFailureKind,
  retryWhileDatabaseBusy,
} from "../data/sqlite/availability/databaseBusyRetry";
export { isDatabaseTransactionBusyError } from "../data/sqlite/availability/databaseUnavailable";
export { clientSQLiteSchema } from "../data/sqlite/schema";
export {
  type ClientSQLiteDatabase as SQLiteDatabase,
  type ClientSQLitePersistenceRuntime as SQLitePersistenceRuntime,
  type ClientSQLiteTransactionScope as SQLiteTransaction,
  getClientSQLitePersistenceRuntime as getSQLitePersistenceRuntime,
} from "../data/sqlite/sqlitePersistenceRuntime";
export {
  assertRestorableLocalSchemaLedger,
  type ClientSqlMutationObserver,
  type ClientSqlStatementObserver,
  createExecSql,
  defineSqlTableSchema,
  type ExecSql,
  type ExecSqlClientLike,
  ensureLocalSchemaMigrated,
  ensureSqlTables,
  isLocalSchemaMigrationLockTimeoutError,
  LOCAL_SCHEMA_MIGRATION_LOCK_TIMEOUT_MESSAGE,
  LOCAL_SCHEMA_MIGRATION_LOCK_TIMEOUT_MS,
  LOCAL_SCHEMA_MIGRATIONS_TABLE,
  LocalSchemaMigrationLockTimeoutError,
  migrateLocalSchema,
  type ObservedClientSqlMutation,
  type ObservedClientSqlStatement,
  observeClientSqlMutations,
  observeClientSqlStatements,
  resetConnectionSchemaMemo,
  runSerializedSqlMutation,
  type SqlArrayRow,
  type SqlBind,
  type SqlRow,
  type SqlRowMode,
  type SqlRowValue,
  type SqlTableSchema,
  unavailableExecSql,
  withLocalSchemaMigrationLock,
} from "../data/sqlite/sqlSchema";
export {
  EPHEMERAL_STORAGE_POLICY,
  isPersistentStorageSupported,
  PERSISTENT_STORAGE_POLICY,
  type RequestPersistentStorageResult,
  requestPersistentStorage,
  resolveStoragePersistencePolicy,
  type StoragePersistencePolicy,
} from "../data/sqlite/storagePersistence";
export {
  type CoLocatedBroadcastChannel,
  type CoLocatedDedicatedWorker,
  type CoLocatedEngineCoordinator,
  type CoLocatedLockManager,
  type CreateCoLocatedEngineCoordinatorOptions,
  createCoLocatedEngineCoordinator,
} from "./engine-worker/coLocatedEngineCoordinator";
export {
  type CoLocatedDatabaseBackend,
  type CoLocatedEngineWorkerHost,
  type CoLocatedWorkerScope,
  type CreateCoLocatedEngineWorkerHostOptions,
  createCoLocatedEngineWorkerHost,
} from "./engine-worker/coLocatedEngineWorker";
export {
  type CoLocatedRustBroadcastChannel,
  type CoLocatedRustCrossTabMessage,
  type CoLocatedRustDedicatedWorker,
  type CoLocatedRustEngineCommand,
  type CoLocatedRustEngineCoordinator,
  type CreateCoLocatedRustEngineCoordinatorOptions,
  createCoLocatedRustEngineCoordinator,
} from "./engine-worker/coLocatedRustEngineCoordinator";
export {
  type ClearableEngineBlobStore,
  type ClosableEngineBlobStore,
  type CoLocatedRustEnginePushEvent,
  type CoLocatedRustEngineRequest,
  type CoLocatedRustEngineResponse,
  type CoLocatedRustEngineResultPayload,
  type CoLocatedRustEngineWorkerEvent,
  type CoLocatedRustEngineWorkerMessage,
  type CoLocatedRustEngineWorkerState,
  INITIAL_CO_LOCATED_RUST_ENGINE_WORKER_STATE,
  isCoLocatedRustEnginePushEvent,
  isCoLocatedRustEngineRequest,
  transitionCoLocatedRustEngineWorkerState,
} from "./engine-worker/coLocatedRustEngineProtocol";
export {
  adaptCoLocatedSqliteDatabase,
  type CoLocatedRustEngineWorkerHost,
  type CoLocatedRustEngineWorkerScope,
  type CoLocatedSyncNetworkOptions,
  type CoLocatedSyncWebSocketLike,
  type CreateCoLocatedRustEngineWorkerHostOptions,
  createCoLocatedRustEngineWorkerHost,
  createInMemoryEngineBlobStore,
} from "./engine-worker/coLocatedRustEngineWorker";
export type {
  CoLocatedSqliteDatabase,
  CoLocatedSqliteStatement,
} from "./engine-worker/coLocatedStorageBridge";
export {
  type EngineWorkerLeaderEffect,
  type EngineWorkerLeaderEvent,
  type EngineWorkerLeaderState,
  type EngineWorkerLeaderTransition,
  INITIAL_ENGINE_WORKER_LEADER_STATE,
  transitionEngineWorkerLeader,
} from "./engine-worker/engineWorkerLeaderMachine";
export {
  type DeleteOpfsSahPoolBlobStoreOptions,
  deleteOpfsSahPoolBlobStore,
  deriveOpfsBlobScopeDirName,
  OPFS_BLOB_STORE_ROOT_DIR,
  type OpenOpfsSahPoolBlobStoreOptions,
  type OpfsDirectoryHandleLike,
  type OpfsFileHandleLike,
  type OpfsSahPoolBlobPackOptions,
  type OpfsSahPoolBlobStore,
  openOpfsSahPoolBlobStore,
  type SyncAccessHandleLike,
} from "./engine-worker/opfsSahPoolBlobStore";
export type {
  CoLocatedCheckpointEntry,
  CoLocatedCheckpointsSnapshot,
  CoLocatedCommandResult,
  CoLocatedCrossTabMessage,
  CoLocatedDomainCommand,
  CoLocatedEngineOpenOptions,
  CoLocatedWorkerRequest,
  CoLocatedWorkerResponse,
} from "./engine-worker/protocol";
