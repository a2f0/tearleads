import type {
  SyncAttentionCategory,
  SyncRefusalCode,
} from "../../data/sync/syncAttention";
import type { PendingHeldPlace } from "./pendingWrites/pendingWritesTypes";

export type ContainerDocumentObjectSyncStatus =
  "synced" | "local-only" | "pending" | "blocked" | "error";

export interface ContainerDocumentObjectSyncState {
  category: SyncAttentionCategory | null;
  /**
   * Unsent edits or attachments are held because the folder's verified signed
   * path changed from where the user wrote them.
   */
  heldPlace?: PendingHeldPlace | undefined;
  /**
   * The server refused the document's own move. Its edits and attachments stay on
   * this device until the user cancels that move or moves the document again.
   */
  refusedMove?: {
    /** The folder that has the document once the move is cancelled, if known. */
    readonly returnContainerId: string | null;
  };
  lastError: string | null;
  pendingAttachmentBytes: number;
  pendingAttachmentCount: number;
  pendingUpdateCount: number;
  refusalCode: SyncRefusalCode | null;
  status: ContainerDocumentObjectSyncStatus;
}

export const syncedContainerDocumentObjectSyncState: ContainerDocumentObjectSyncState =
  {
    category: null,
    lastError: null,
    pendingAttachmentBytes: 0,
    pendingAttachmentCount: 0,
    pendingUpdateCount: 0,
    refusalCode: null,
    status: "synced",
  };

function resolveObjectSyncStatus(input: {
  blocked: boolean;
  category: SyncAttentionCategory | null;
  lastError: string | null;
  localOnly: boolean;
}): ContainerDocumentObjectSyncStatus {
  if (input.blocked) {
    return "blocked";
  }
  if (input.lastError && input.category !== "waiting") {
    return "error";
  }
  return input.localOnly ? "local-only" : "pending";
}

type SyncStateRefusalInput =
  | {
      category?: SyncAttentionCategory | null | undefined;
      refusalCode?: null | undefined;
    }
  | {
      /** Required when supplying a `refusalCode`; engine RPCs return both together. */
      category: SyncAttentionCategory | null;
      refusalCode: SyncRefusalCode | null;
    };

export function createContainerDocumentObjectSyncState(
  input: {
    blocked?: boolean | undefined;
    hasPendingIntent?: boolean | undefined;
    lastError?: string | null | undefined;
    localOnly?: boolean | undefined;
    pendingAttachmentBytes?: number | null | undefined;
    pendingAttachmentCount?: number | null | undefined;
    pendingUpdateCount?: number | null | undefined;
  } & SyncStateRefusalInput,
): ContainerDocumentObjectSyncState {
  const blocked = input.blocked === true;
  const hasPendingIntent = input.hasPendingIntent === true;
  const localOnly = input.localOnly === true;
  const lastError = input.lastError ?? null;
  const refusalCode =
    input.refusalCode ?? (lastError ? "server_rejected" : null);
  const pendingAttachmentBytes = input.pendingAttachmentBytes ?? 0;
  const pendingAttachmentCount = input.pendingAttachmentCount ?? 0;
  const pendingUpdateCount = input.pendingUpdateCount ?? 0;

  const isSynced =
    !blocked &&
    !hasPendingIntent &&
    !lastError &&
    !refusalCode &&
    !localOnly &&
    pendingAttachmentBytes === 0 &&
    pendingAttachmentCount === 0 &&
    pendingUpdateCount === 0;
  if (isSynced) {
    return syncedContainerDocumentObjectSyncState;
  }

  const category =
    input.category ??
    (refusalCode === "server_rejected" ? "sync-problem" : null);

  return {
    category,
    lastError,
    pendingAttachmentBytes,
    pendingAttachmentCount,
    pendingUpdateCount,
    refusalCode,
    status: resolveObjectSyncStatus({
      blocked,
      category,
      lastError,
      localOnly,
    }),
  };
}
