import type {
  SyncAttentionCategory,
  SyncRefusalCode,
} from "../../../data/sync/syncAttention";

export type PendingWriteQueueObjectKind = "container" | "document" | "unknown";

export type PendingWriteQueueOperationKind =
  | "attachment"
  | "create"
  | "deferred-update"
  | "move"
  | "revalidation"
  | "update";

export type PendingWriteQueueOperationStatus = "pending" | "blocked";
export type PendingWriteQueueItemStatus =
  | PendingWriteQueueOperationStatus
  | "error";

/** Something that has to leave a folder on the server before that folder is moved. */
interface PendingLeaver {
  readonly isFolder: boolean;
  /** Its name on this device, if there is one. */
  readonly name: string | null;
  /** How many more have to leave. */
  readonly others: number;
}

/** Safe, payload-free description of one kind of durable outbound work. */
export interface PendingWriteQueueOperation {
  readonly byteLength: number;
  readonly category: SyncAttentionCategory | null;
  readonly count: number;
  readonly createdAt: string | null;
  readonly kind: PendingWriteQueueOperationKind;
  readonly lastAttemptedAt: string | null;
  readonly lastError: string | null;
  /** How the last try ended, if it is simply repeated. Nothing was refused. */
  readonly lastTryError?: string | null;
  /** Of a folder's move that is kept back: what it waits for. */
  readonly leaver?: PendingLeaver | null;
  readonly refusalCode: SyncRefusalCode | null;
  /** Of a move: the folder that has the item once it is cancelled, if known. */
  readonly returnContainerId?: string | null;
  readonly status: PendingWriteQueueOperationStatus;
  readonly targetContainerId: string | null;
  readonly updatedAt: string | null;
}

/**
 * Verified signed folder path that holds unsent work until the user confirms
 * sending to it. `containerIds` and `containerNames` are ordered outermost
 * folder first, matching the verified signed path `heldPath`.
 */
export interface PendingHeldPlace {
  readonly containerIds: ReadonlyArray<string>;
  readonly containerNames: ReadonlyArray<string>;
  readonly heldPath: string;
}

/**
 * Identity-wide pending work grouped by its logical container, document, or
 * otherwise unknown document namespace. Serialized Loro updates, storage keys,
 * encryption material, and attachment upload identities are intentionally not
 * exposed.
 */
export interface PendingWriteQueueItem {
  readonly category: SyncAttentionCategory | null;
  readonly containerId: string | null;
  readonly createdAt: string | null;
  /**
   * Present when unsent work is waiting for user confirmation because its
   * folder's verified signed path changed from where the user typed.
   */
  readonly heldPlace?: PendingHeldPlace | undefined;
  readonly localId: string;
  readonly name: string | null;
  /** Present only for an unrecognized `documents.app_kind` namespace. */
  readonly namespace: string | null;
  readonly objectKind: PendingWriteQueueObjectKind;
  readonly operations: ReadonlyArray<PendingWriteQueueOperation>;
  readonly organizationId: string | null;
  readonly primaryRefusalCode: SyncRefusalCode | null;
  readonly remoteId: string | null;
  readonly status: PendingWriteQueueItemStatus;
  readonly updatedAt: string | null;
}
