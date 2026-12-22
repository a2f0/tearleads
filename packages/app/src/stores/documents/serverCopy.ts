/**
 * What the server has of a document, as far as this device can tell.
 *
 * - `none`: the document was never sent.
 * - `unsettled`: changes are on their way in either direction, or the document
 *   is not open and says nothing yet.
 * - `complete`: every change that this device shows.
 */
export type ServerCopy = "none" | "unsettled" | "complete";

/** A value that is undefined is not known yet, which never makes a copy complete. */
export function serverCopyOf(document: {
  readonly documentId?: string | null | undefined;
  readonly hasPendingLocalWrites?: boolean | undefined;
  readonly syncing?: boolean | undefined;
}): ServerCopy {
  if (document.documentId === null) return "none";
  return document.documentId !== undefined &&
    document.hasPendingLocalWrites === false &&
    document.syncing === false
    ? "complete"
    : "unsettled";
}
