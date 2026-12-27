/**
 * A pull that left the download queue with its content fully stored, with
 * what a host needs to list and open it: a document's container (null when
 * it is orphaned), a folder's name, and a file's name and stored blob.
 *
 * Populated by the Rust engine's bounded completed-download history
 * (`sync_download_history.rs`) and read through `listDownloadHistory`.
 */
export type CompletedDownloadItem =
  | {
      readonly localId: string;
      readonly documentId: string;
      readonly objectKind: "document";
      readonly title: string | null;
      readonly containerId: string | null;
    }
  | {
      readonly localId: string;
      readonly documentId: string;
      readonly objectKind: "container";
      readonly title: string | null;
    }
  | {
      readonly localId: string;
      readonly documentId: string;
      readonly objectKind: "attachment";
      readonly slotId: string;
      readonly fileName: string;
      /** The owning document's title. */
      readonly title: string;
      /** The owning document's container. */
      readonly containerId: string | null;
      readonly storageKey: string;
      /** Null until the server blob identity is known. */
      readonly blobId: string | null;
    };

/** The downloads this scope saw finish, newest first. */
export interface DomainDownloadHistorySnapshot {
  readonly completed: ReadonlyArray<CompletedDownloadItem>;
}
