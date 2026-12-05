import {
  classifySyncRefusalCode,
  type SyncAttentionCategory,
  type SyncRefusalCode,
} from "../../data/sync/syncAttention";

export type ContainerDocumentObjectSyncStatus =
  | "synced"
  | "local-only"
  | "pending"
  | "blocked"
  | "error";

export interface ContainerDocumentObjectSyncState {
  category: SyncAttentionCategory | null;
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

export function createContainerDocumentObjectSyncState(input: {
  blocked?: boolean | undefined;
  hasPendingIntent?: boolean | undefined;
  lastError?: string | null | undefined;
  localOnly?: boolean | undefined;
  pendingAttachmentBytes?: number | null | undefined;
  pendingAttachmentCount?: number | null | undefined;
  pendingUpdateCount?: number | null | undefined;
  refusalCode?: SyncRefusalCode | null | undefined;
}): ContainerDocumentObjectSyncState {
  const blocked = input.blocked === true;
  const hasPendingIntent = input.hasPendingIntent === true;
  const lastError = input.lastError ?? null;
  const refusalCode =
    input.refusalCode ?? (lastError ? "server_rejected" : null);
  const pendingAttachmentBytes = input.pendingAttachmentBytes ?? 0;
  const pendingAttachmentCount = input.pendingAttachmentCount ?? 0;
  const pendingUpdateCount = input.pendingUpdateCount ?? 0;

  if (
    !blocked &&
    !hasPendingIntent &&
    !lastError &&
    !refusalCode &&
    !input.localOnly &&
    pendingAttachmentBytes === 0 &&
    pendingAttachmentCount === 0 &&
    pendingUpdateCount === 0
  ) {
    return syncedContainerDocumentObjectSyncState;
  }

  return {
    category: refusalCode ? classifySyncRefusalCode(refusalCode) : null,
    lastError,
    pendingAttachmentBytes,
    pendingAttachmentCount,
    pendingUpdateCount,
    refusalCode,
    status: blocked
      ? "blocked"
      : lastError
        ? "error"
        : input.localOnly
          ? "local-only"
          : "pending",
  };
}
