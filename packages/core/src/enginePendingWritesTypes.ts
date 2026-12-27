export type EnginePendingWriteObjectKind = "container" | "document" | "unknown";

export type EnginePendingWriteOperationKind =
  | "attachment"
  | "create"
  | "deferred-update"
  | "move"
  | "revalidation"
  | "update";

export type EnginePendingWriteOperationStatus = "pending" | "blocked";
export type EnginePendingWriteItemStatus =
  EnginePendingWriteOperationStatus | "error";

/** Something that has to leave a folder on the server before that folder is moved. */
export interface EnginePendingLeaver {
  readonly isFolder: boolean;
  /** Its name on this device, if there is one. */
  readonly name: string | null;
  /** How many more have to leave. */
  readonly others: number;
}

/** Verified signed folder path holding unsent work until user confirmation. */
export interface EnginePendingHeldPlace {
  readonly heldPath: string;
  readonly containerIds: ReadonlyArray<string>;
  readonly containerNames: ReadonlyArray<string>;
}

/** Safe, payload-free description of one kind of durable outbound work. */
export interface EnginePendingWriteOperation {
  readonly byteLength: number;
  readonly category: string | null;
  readonly count: number;
  readonly createdAt: string | null;
  readonly kind: EnginePendingWriteOperationKind;
  readonly lastAttemptedAt: string | null;
  readonly lastError: string | null;
  /** How the last try ended, if it is simply repeated. Nothing was refused. */
  readonly lastTryError?: string | null;
  /** Of a folder's move that is kept back: what it waits for. */
  readonly leaver?: EnginePendingLeaver | null;
  readonly refusalCode: string | null;
  /** Of a move: the folder that has the item once it is cancelled, if known. */
  readonly returnContainerId?: string | null;
  readonly status: EnginePendingWriteOperationStatus;
  readonly targetContainerId: string | null;
  readonly updatedAt: string | null;
}

/** Identity-wide pending work grouped by logical container, document, or namespace. */
export interface EnginePendingWriteItem {
  readonly category: string | null;
  readonly containerId: string | null;
  readonly createdAt: string | null;
  readonly heldPlace?: EnginePendingHeldPlace | undefined;
  readonly localId: string;
  readonly name: string | null;
  readonly namespace: string | null;
  readonly objectKind: EnginePendingWriteObjectKind;
  readonly operations: ReadonlyArray<EnginePendingWriteOperation>;
  readonly organizationId: string | null;
  readonly primaryRefusalCode: string | null;
  readonly remoteId: string | null;
  readonly status: EnginePendingWriteItemStatus;
  readonly updatedAt: string | null;
}

export interface EngineConfirmHeldPlaceInput {
  readonly appKind: string;
  readonly localId: string;
  readonly heldPath: string;
}

export interface EngineConfirmHeldPlaceResult {
  readonly confirmed: boolean;
}

export interface EngineListPendingWritesInput {
  readonly limit?: number;
  /** Whether to work out what each folder waits for that is not moved yet. */
  readonly withLeavers?: boolean;
}

export interface EnginePendingWritesResult {
  readonly items: ReadonlyArray<EnginePendingWriteItem>;
  readonly orphanedDocumentCount: number;
  readonly orphanedDocumentIds: ReadonlyArray<string>;
  readonly retainedRecoveryFolderCount: number;
  readonly retainedRecoveryFolderIds: ReadonlyArray<string>;
  readonly totalCount: number;
  readonly leaversError?: string | null;
}

export type EngineDocumentSyncStatus =
  "synced" | "local-only" | "pending" | "blocked" | "error";

export interface EngineRefusedDocumentMove {
  readonly returnContainerId: string | null;
}

export interface EngineDocumentSyncState {
  readonly status: EngineDocumentSyncStatus;
  readonly category: string | null;
  readonly refusalCode: string | null;
  readonly lastError: string | null;
  readonly pendingUpdateCount: number;
  readonly pendingAttachmentCount: number;
  readonly pendingAttachmentBytes: number;
  readonly heldPlace?: EnginePendingHeldPlace | undefined;
  readonly refusedMove?: EngineRefusedDocumentMove | undefined;
  readonly syncFailureAttemptedAt: string | null;
}
