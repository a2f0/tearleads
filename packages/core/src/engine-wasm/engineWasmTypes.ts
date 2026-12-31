import type {
  EngineLocalIntentLane,
  EngineLocalIntentStatus,
} from "../engine/engineLocalIntents";
import type { EngineDocumentSessionRow } from "../engine/engineSessionTypes";
import type {
  EngineWasmBlobStore,
  EngineWasmSqliteDatabase,
} from "./engineWasmCodec";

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
  /**
   * Opt-in gate enabling mutating local seed commands (`seedLocalContinuity`,
   * `seedLocalSyncRefusals`) on this engine instance. Defaults to `false` and
   * cannot be escalated to `true` after initialization.
   */
  readonly allowLocalSeeding?: boolean;
  readonly nowMs?: () => number;
  readonly fillRandomBytes?: (dest: Uint8Array) => void;
}

export interface EngineLocalIntentSummary {
  readonly id: string;
  readonly lane: EngineLocalIntentLane;
  readonly intentType: string;
  readonly subjectId: string;
  readonly localId: string | null;
  readonly targetContainerId: string;
  readonly sourceContainerId: string | null;
  readonly syncStatus: EngineLocalIntentStatus;
  readonly holdKind: string | null;
  readonly holdSince: string | null;
  readonly failureCode: string | null;
  readonly lastError: string | null;
  readonly lastAttemptedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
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
  readonly metadataDocumentId?: string;
  readonly displayName?: string;
  readonly systemSlot?: string;
  readonly icon?: string;
  readonly effectiveAccessLevel?: string;
  readonly rootLaneMember?: boolean;
  readonly localCreatedAt?: string;
  readonly localUpdatedAt?: string;
  readonly serverCreatedAt?: string;
  readonly serverUpdatedAt?: string;
}

export type EngineWasmContainerSyncState =
  "local-only" | "pending" | "synced" | "blocked";

export interface EngineWasmContainerSummary {
  readonly id: string;
  readonly organizationId: string;
  readonly parentId: string | null;
  readonly metadataDocumentId?: string | null;
  readonly displayName: string | null;
  readonly icon?: string | null;
  readonly systemSlot: string | null;
  /**
   * A role that the unsigned listing claims and no signed head confirms yet. It
   * only tells which folder's signed head to read; it is not the role. The one
   * claim that `systemSlot` repeats is that of a root with the organization's
   * group names, so that nothing takes it for the user's own root. Whoever looks
   * for that folder by its role must therefore refuse one that has this claim.
   */
  readonly claimedSystemSlot?: string;
  readonly effectiveAccessLevel: string;
  readonly rootLaneMember: boolean;
  readonly localCreatedAt?: string;
  readonly localUpdatedAt: string;
  readonly serverCreatedAt?: string | null;
  readonly serverUpdatedAt?: string | null;
  readonly primaryDocumentId?: string | null;
  readonly syncState?: EngineWasmContainerSyncState;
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
  readonly icon?: string;
  readonly effectiveAccessLevel?: string;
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
  readonly calendarChanged: boolean;
  readonly contactProjected: boolean;
  readonly contactChanged: boolean;
}

export interface EngineWasmReadDocumentResult {
  readonly localId: string;
  readonly documentKind: string;
  readonly text: string;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly rows: ReadonlyArray<EngineDocumentSessionRow>;
  readonly attachments: ReadonlyArray<{
    readonly slotId: string;
    readonly name: string;
    readonly mimeType: string | null;
    readonly byteLength: number;
    readonly contentSha256: string;
  }>;
  readonly versionVector: string;
}

export interface EngineWasmDocumentAvatar {
  readonly blobId: string | null;
  readonly storageKey: string;
  readonly mimeType: string | null;
  readonly byteLength: number;
}

/** What this device knows of a document's signed state and of its sync. */
interface EngineWasmDocumentSecurity {
  /** Null until the hash of the signed state is known. */
  readonly accessEpoch: number | null;
  /** Null if the server keeps no track of commits. */
  readonly lastCommitLsn: string | null;
  /** How many updates have reused operation IDs of this device. */
  readonly peerPreemptionCount: number;
}

export interface EngineWasmDocumentSummary {
  readonly localId: string;
  readonly documentId: string | null;
  readonly containerId?: string | null;
  readonly organizationId?: string | null;
  readonly documentKind: string;
  readonly title: string;
  readonly icon?: string | null;
  readonly createdAt?: string | null;
  readonly updatedAt: string;
  readonly effectiveAccessLevel?: string | null;
  readonly accessStateHash?: string | null;
  readonly avatar?: EngineWasmDocumentAvatar | null;
  /** Only from `loadDocumentSummary`. */
  readonly security?: EngineWasmDocumentSecurity | undefined;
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
  readonly containerId?: string | null;
  readonly documentId?: string | null;
  readonly rowId?: string | null;
  readonly canWrite?: boolean;
  readonly notes?: string;
  readonly timeZone?: string | null;
  readonly repeat?: string;
  readonly repeatRule?: string | null;
  readonly repeatInterval?: number;
  readonly repeatUntil?: string | null;
  readonly exdates?: ReadonlyArray<string>;
  readonly calendarColor?: string | null;
  readonly documentKind?: string | null;
  readonly documentTitle?: string | null;
  readonly updatedAt?: string | null;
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
  /** Moves and links that waited in the file to be sent, and were left out. */
  readonly droppedMoveCount: number;
  /** Attachments that waited in the file to be uploaded, and were left out without content. */
  readonly droppedFileCount: number;
  readonly signingFingerprint: string | null;
}
