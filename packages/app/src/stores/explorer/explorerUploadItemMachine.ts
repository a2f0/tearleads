import { getRustSliceViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import { ExplorerUploadEventKind, ExplorerUploadStatus } from "@tearleads/core";

/**
 * One file's upload, from selection to a confirmed remote copy.
 *
 * - `queued`: waiting behind earlier files or selections.
 * - `importing`: being ingested into a local document.
 * - `imported`: stored locally as `localId` and waiting to sync. The Uploads
 *   view refines it with the document's sync lane, and `storageKeys` name its
 *   attachment blobs so the view can show their transferred bytes.
 * - `uploaded`: the SDK confirmed the document synced, with nothing pending.
 * - `removed`: the document was deleted before its upload was confirmed.
 * - `failed`: the file or its selection failed; `error` says why.
 * - `cancelled`: the user, or the view's teardown, stopped it first.
 */
export type ExplorerUploadItemStatus =
  | "queued"
  | "importing"
  | "imported"
  | "uploaded"
  | "removed"
  | "failed"
  | "cancelled";

export interface ExplorerUploadItem {
  containerId: string;
  error: string | null;
  fileName: string;
  fileSize: number;
  id: string;
  localId: string | null;
  status: ExplorerUploadItemStatus;
  storageKeys: ReadonlyArray<string>;
}

export type ExplorerUploadItemEvent =
  | { readonly type: "import-started" }
  | {
      readonly localId: string;
      readonly storageKeys: ReadonlyArray<string>;
      readonly type: "imported";
    }
  /**
   * One file failed. It may already be imported: a summary read after the
   * import can still fail the file, while its durable document syncs.
   */
  | { readonly error: string; readonly type: "file-failed" }
  /** The whole selection was refused before this file was imported. */
  | { readonly error: string; readonly type: "selection-failed" }
  | { readonly type: "cancelled" }
  | { readonly type: "upload-confirmed" }
  /** The SDK no longer has the imported file's document to confirm. */
  | { readonly type: "document-missing" };

export function isOutstandingUploadItem(item: ExplorerUploadItem): boolean {
  return item.status === "queued" || item.status === "importing";
}

/** A file still on its way to the server: outstanding, or imported and awaiting its upload. */
export function isUnfinishedUploadItem(item: ExplorerUploadItem): boolean {
  return isOutstandingUploadItem(item) || item.status === "imported";
}

function encodeUploadStatus(
  status: ExplorerUploadItemStatus,
): ExplorerUploadStatus {
  switch (status) {
    case "queued":
      return ExplorerUploadStatus.QUEUED;
    case "importing":
      return ExplorerUploadStatus.IMPORTING;
    case "imported":
      return ExplorerUploadStatus.IMPORTED;
    case "uploaded":
      return ExplorerUploadStatus.UPLOADED;
    case "removed":
      return ExplorerUploadStatus.REMOVED;
    case "failed":
      return ExplorerUploadStatus.FAILED;
    case "cancelled":
      return ExplorerUploadStatus.CANCELLED;
  }
}

function decodeUploadStatus(
  status: ExplorerUploadStatus,
): ExplorerUploadItemStatus {
  switch (status) {
    case ExplorerUploadStatus.QUEUED:
      return "queued";
    case ExplorerUploadStatus.IMPORTING:
      return "importing";
    case ExplorerUploadStatus.IMPORTED:
      return "imported";
    case ExplorerUploadStatus.UPLOADED:
      return "uploaded";
    case ExplorerUploadStatus.REMOVED:
      return "removed";
    case ExplorerUploadStatus.FAILED:
      return "failed";
    case ExplorerUploadStatus.CANCELLED:
      return "cancelled";
    default:
      throw new Error(`Unexpected explorer upload status: ${status}`);
  }
}

function encodeUploadEvent(event: ExplorerUploadItemEvent): {
  eventError: string;
  eventKind: ExplorerUploadEventKind;
  eventLocalId: string;
  eventStorageKeys: string[];
} {
  switch (event.type) {
    case "import-started":
      return {
        eventError: "",
        eventKind: ExplorerUploadEventKind.IMPORT_STARTED,
        eventLocalId: "",
        eventStorageKeys: [],
      };
    case "imported":
      return {
        eventError: "",
        eventKind: ExplorerUploadEventKind.IMPORTED,
        eventLocalId: event.localId,
        eventStorageKeys: [...event.storageKeys],
      };
    case "file-failed":
      return {
        eventError: event.error,
        eventKind: ExplorerUploadEventKind.FILE_FAILED,
        eventLocalId: "",
        eventStorageKeys: [],
      };
    case "selection-failed":
      return {
        eventError: event.error,
        eventKind: ExplorerUploadEventKind.SELECTION_FAILED,
        eventLocalId: "",
        eventStorageKeys: [],
      };
    case "cancelled":
      return {
        eventError: "",
        eventKind: ExplorerUploadEventKind.CANCELLED,
        eventLocalId: "",
        eventStorageKeys: [],
      };
    case "upload-confirmed":
      return {
        eventError: "",
        eventKind: ExplorerUploadEventKind.UPLOAD_CONFIRMED,
        eventLocalId: "",
        eventStorageKeys: [],
      };
    case "document-missing":
      return {
        eventError: "",
        eventKind: ExplorerUploadEventKind.DOCUMENT_MISSING,
        eventLocalId: "",
        eventStorageKeys: [],
      };
  }
}

/**
 * Pure transition backed by `tearleads-viewmodels`; returns the same reference
 * for ignored events. `uploaded`, `removed`, `failed`, and `cancelled` are
 * terminal.
 *
 * | state \ event    | queued    | importing | imported           |
 * | ---------------- | --------- | --------- | ------------------ |
 * | import-started   | importing | (same)    | (same)             |
 * | imported         | imported  | imported  | (same)             |
 * | file-failed      | failed    | failed    | failed             |
 * | selection-failed | failed    | failed    | (same)             |
 * | cancelled        | cancelled | cancelled | (same)             |
 * | upload-confirmed | (same)    | (same)    | uploaded           |
 * | document-missing | (same)    | (same)    | removed            |
 */
export function transitionExplorerUploadItem(
  item: ExplorerUploadItem,
  event: ExplorerUploadItemEvent,
): ExplorerUploadItem {
  const response = getRustSliceViewModelClient().transitionExplorerUploadItem({
    currentError: item.error ?? undefined,
    currentLocalId: item.localId ?? undefined,
    currentStorageKeys: [...item.storageKeys],
    status: encodeUploadStatus(item.status),
    ...encodeUploadEvent(event),
  });
  if (!response.changed) {
    return item;
  }
  return {
    ...item,
    error: response.error ?? null,
    localId: response.localId ?? null,
    status: decodeUploadStatus(response.status),
    storageKeys:
      event.type === "imported" ? event.storageKeys : item.storageKeys,
  };
}
