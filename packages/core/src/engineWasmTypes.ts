import type {
  EngineWasmBlobStore,
  EngineWasmSqliteDatabase,
} from "./engineWasmCodec";
import type { EngineWasmHostState } from "./engineWasmState";
import type {
  EngineWasmSyncConfig,
  EngineWasmSyncHttpResponse,
  EngineWasmSyncSessionInput,
  EngineWasmSyncStatus,
} from "./engineWasmSyncTypes";

export interface EngineWasmBlobEncryption {
  /** Exact 32-byte AES-256-GCM key passed into `EncryptedBlobStore` inside WASM. */
  readonly key: Uint8Array;
  /** Non-empty namespace bound into every encrypted blob's AAD (typically `scopeKey`). */
  readonly namespace: string;
}

export interface CreateEngineWasmHostOptions {
  readonly wasmModule: WebAssembly.Module | BufferSource;
  readonly database: EngineWasmSqliteDatabase;
  readonly blobs: EngineWasmBlobStore;
  /**
   * Key and namespace used by `tearleads-engine-wasm` to wrap `blobs` inside
   * Tearleads' v2 chunked AES-256-GCM `EncryptedBlobStore`. When omitted, an
   * ephemeral random 32-byte key and namespace are generated for this instance
   * so plaintext attachment bytes are never written to `blobs`.
   */
  readonly blobEncryption?: EngineWasmBlobEncryption;
  /**
   * Device/runtime-local secret peer seed (never persisted to SQLite or `.tbu`
   * backups) matching `getRuntimePeerSeed` in `@tearleads/client-sdk`. Browser
   * hosts MUST pass a tab/device-stable seed so Loro version vectors do not
   * accumulate a new peer after every reload; omitting it falls back to a
   * single random UUID for this host instance.
   */
  readonly runtimePeerSeed?: string;
  readonly nowMs?: () => number;
  readonly fillRandomBytes?: (dest: Uint8Array) => void;
}

export interface EngineWasmVersionInfo {
  readonly version: string;
  readonly schemaVersion: number;
  readonly tableCount: number;
  readonly registeredKinds: ReadonlyArray<string>;
}

export interface EngineWasmMigrateResult {
  readonly schemaVersion: number;
  readonly tableCount: number;
}

export interface EngineWasmContainerInput {
  readonly id: string;
  readonly organizationId: string;
  readonly parentId?: string;
  readonly displayName?: string;
  readonly systemSlot?: string;
  readonly icon?: string;
  readonly effectiveAccessLevel?: string;
  readonly rootLaneMember?: boolean;
}

export interface EngineWasmContainerSummary {
  readonly id: string;
  readonly organizationId: string;
  readonly parentId: string | null;
  readonly displayName: string | null;
  readonly systemSlot: string | null;
  readonly effectiveAccessLevel: string;
  readonly rootLaneMember: boolean;
  readonly localUpdatedAt: string;
}

export interface EngineWasmAttachmentInput {
  readonly slotId: string;
  readonly storageKey?: string;
  readonly blobId?: string;
  readonly name: string;
  readonly mimeType?: string;
  readonly byteLength: number;
  readonly contentSha256: string;
}

export interface EngineWasmSaveDocumentInput {
  readonly localId: string;
  readonly documentId?: string;
  readonly containerId?: string;
  readonly organizationId?: string;
  readonly documentKind?: string;
  readonly text?: string;
  readonly fields?: Readonly<Record<string, string | null>>;
  readonly rows?: ReadonlyArray<{
    readonly id: string;
    readonly fields: Readonly<Record<string, string>>;
  }>;
  readonly attachments?: ReadonlyArray<EngineWasmAttachmentInput>;
  /** Optional per-call runtime peer seed override (defaults to the host's `runtimePeerSeed`). */
  readonly runtimePeerSeed?: string;
  readonly userId?: string;
}

export interface EngineWasmSaveDocumentResult {
  readonly localId: string;
  readonly documentKind: string;
  readonly title: string;
  readonly snapshotEndVersion: string;
  readonly queuedUpdateId: string;
  readonly searchIndexed: boolean;
  readonly calendarItemCount: number;
  readonly contactProjected: boolean;
}

export interface EngineWasmReadDocumentResult {
  readonly localId: string;
  readonly documentKind: string;
  readonly text: string;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly rows: ReadonlyArray<{
    readonly id: string;
    readonly fields: Readonly<Record<string, string>>;
  }>;
  readonly attachments: ReadonlyArray<{
    readonly slotId: string;
    readonly name: string;
    readonly mimeType: string | null;
    readonly byteLength: number;
    readonly contentSha256: string;
  }>;
  readonly versionVector: string;
}

export interface EngineWasmDocumentSummary {
  readonly localId: string;
  readonly documentId: string | null;
  readonly documentKind: string;
  readonly title: string;
  readonly updatedAt: string;
}

export interface EngineWasmCalendarItem {
  readonly localId: string;
  readonly itemKey: string;
  readonly category: string;
  readonly title: string;
  readonly allDay: boolean;
  readonly startDate: string;
  readonly startTime: string | null;
  readonly endDate: string;
  readonly endTime: string | null;
  readonly location: string;
}

export interface EngineWasmBackupExportCommonOptions {
  readonly databaseId?: string;
  readonly includeBlobs?: boolean;
  readonly kdfIterations?: number;
  readonly signingFingerprint?: string;
  readonly userAgent?: string;
}

export type EngineWasmBackupExportOptions =
  | (EngineWasmBackupExportCommonOptions & {
      readonly password: string;
      readonly allowUnencrypted?: false;
    })
  | (EngineWasmBackupExportCommonOptions & {
      readonly password?: undefined;
      /** Explicit opt-out required when omitting `password` to emit a plaintext archive. */
      readonly allowUnencrypted: true;
    });

export interface EngineWasmBackupExportResult {
  readonly fileName: string;
  readonly bytes: Uint8Array;
  readonly tableCount: number;
  readonly rowCount: number;
  readonly blobCount: number;
  readonly blobBytes: number;
}

export interface EngineWasmBackupInspectResult {
  readonly format: string;
  readonly version: number;
  readonly encrypted: boolean;
  readonly createdAt: string;
  readonly signingFingerprint: string | null;
  readonly tableCount: number;
  readonly rowCount: number;
  readonly blobCount: number;
  readonly blobBytes: number;
}

export interface EngineWasmBackupRestoreOptions {
  readonly password?: string;
  /** Explicit opt-in required to restore an unencrypted `.tbu` archive. */
  readonly allowUnencrypted?: boolean;
  readonly trustDomain?: string;
}

export interface EngineWasmBackupRestoreResult {
  readonly tableCount: number;
  readonly rowCount: number;
  readonly restoredBlobCount: number;
  readonly rebuiltFtsTables: number;
  readonly signingFingerprint: string | null;
}

export interface EngineWasmHost {
  readonly state: EngineWasmHostState;
  version(): EngineWasmVersionInfo;
  migrateSchema(): EngineWasmMigrateResult;
  upsertContainer(params: EngineWasmContainerInput): { readonly id: string };
  listContainers(
    organizationId?: string,
  ): ReadonlyArray<EngineWasmContainerSummary>;
  saveDocument(
    params: EngineWasmSaveDocumentInput,
  ): EngineWasmSaveDocumentResult;
  readDocument(localId: string): EngineWasmReadDocumentResult;
  listDocuments(containerId: string): ReadonlyArray<EngineWasmDocumentSummary>;
  searchDocuments(query: string, limit?: number): ReadonlyArray<string>;
  queryCalendar(
    startDate: string,
    endDate: string,
  ): ReadonlyArray<EngineWasmCalendarItem>;
  writeBlob(
    storageKey: string,
    bytes: Uint8Array,
  ): { readonly byteLength: number };
  readBlob(storageKey: string): Uint8Array | null;
  deleteBlob(storageKey: string): void;
  exportBackup(
    options: EngineWasmBackupExportOptions,
  ): EngineWasmBackupExportResult;
  inspectBackup(
    archiveBytes: Uint8Array,
    password?: string,
  ): EngineWasmBackupInspectResult;
  restoreBackup(
    archiveBytes: Uint8Array,
    options?: EngineWasmBackupRestoreOptions,
  ): EngineWasmBackupRestoreResult;
  syncInit(config: EngineWasmSyncConfig): EngineWasmSyncStatus;
  syncSetSession(session: EngineWasmSyncSessionInput): EngineWasmSyncStatus;
  syncRequestCrawl(options?: {
    readonly parentId?: string;
    readonly containerId?: string;
  }): EngineWasmSyncStatus;
  syncStep(): EngineWasmSyncStatus;
  syncDeliverHttpResponse(
    requestId: number,
    response: EngineWasmSyncHttpResponse,
  ): EngineWasmSyncStatus;
  syncDeliverHttpError(
    requestId: number,
    message: string,
  ): EngineWasmSyncStatus;
  syncOnWsOpen(): EngineWasmSyncStatus;
  syncOnWsFrame(text: string): EngineWasmSyncStatus;
  syncOnWsClose(code?: number): EngineWasmSyncStatus;
  syncOnTimer(timerId: number): EngineWasmSyncStatus;
  syncLogout(): EngineWasmSyncStatus;
  syncStatus(): EngineWasmSyncStatus;
  dispose(): void;
}
