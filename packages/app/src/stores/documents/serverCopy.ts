/**
 * What the server has of a document, as far as this device can tell.
 *
 * - `none`: the server has no copy, so the document has no id there. It was not
 *   sent yet, or a remote reset cleared the id and all of it waits again.
 * - `unsettled`: changes are on their way in either direction, or the document
 *   is not open and says nothing yet. The id is null where it is not known.
 * - `complete`: every change that this device shows, up to `version`.
 */
export type ServerCopy =
  | { readonly status: "none" }
  | {
      readonly status: "unsettled";
      readonly documentId: string | null;
    }
  | {
      readonly status: "complete";
      readonly documentId: string;
      readonly version: string;
    };

/** What a document says that is not open. */
export const UNOPENED_SERVER_COPY: ServerCopy = {
  documentId: null,
  status: "unsettled",
};

/** The version that the server has all of, or null while that is not known. */
export function completeVersionOf(copy: ServerCopy): string | null {
  return copy.status === "complete" ? copy.version : null;
}

export function sameServerCopy(
  left: ServerCopy = UNOPENED_SERVER_COPY,
  right: ServerCopy = UNOPENED_SERVER_COPY,
): boolean {
  if (left.status === "none" || right.status === "none") {
    return left.status === right.status;
  }
  // Only a complete copy has a version.
  return (
    left.documentId === right.documentId &&
    completeVersionOf(left) === completeVersionOf(right)
  );
}

/**
 * Pass one snapshot of one document. Parts that arrive at different times do not
 * belong together: a new row beside an old id would pass for a row that was
 * never sent, and beside an old version for one that the server has.
 *
 * Only an opened document says whether it has changes to send. Before, a
 * missing id may just not be known yet. So a document that says nothing about
 * its changes, or is not ready, is unsettled.
 */
export function serverCopyOf(document: {
  readonly documentId?: string | null | undefined;
  readonly hasPendingLocalWrites?: boolean | undefined;
  readonly ready?: boolean | undefined;
  readonly syncing?: boolean | undefined;
  readonly versionVector?: string | undefined;
}): ServerCopy {
  const { documentId, syncing, versionVector: version } = document;
  const pending =
    document.ready === false ? undefined : document.hasPendingLocalWrites;
  if (documentId === null && pending !== undefined) return { status: "none" };
  return documentId && version && pending === false && syncing === false
    ? { documentId, status: "complete", version }
    : { documentId: documentId || null, status: "unsettled" };
}
