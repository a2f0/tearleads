/**
 * What the server has of a document, as far as this device can tell.
 *
 * - `none`: the document was never sent, so it has no id there.
 * - `unsettled`: changes are on their way in either direction, or the document
 *   is not open and says nothing yet. The id is null where it is not known.
 * - `complete`: every change that this device shows.
 */
export type ServerCopy =
  | { readonly status: "none" }
  | {
      readonly status: "unsettled";
      readonly documentId: string | null;
      readonly syncing: boolean;
    }
  | { readonly status: "complete"; readonly documentId: string };

/**
 * Only an opened document says whether it has changes to send. Before, a
 * missing id may just not be known yet. So a document that says nothing about
 * its changes, or is not ready, is unsettled.
 */
export function serverCopyOf(document: {
  readonly documentId?: string | null | undefined;
  readonly hasPendingLocalWrites?: boolean | undefined;
  readonly ready?: boolean | undefined;
  readonly syncing?: boolean | undefined;
}): ServerCopy {
  const { documentId, syncing } = document;
  const pending =
    document.ready === false ? undefined : document.hasPendingLocalWrites;
  if (documentId === null && pending !== undefined) return { status: "none" };
  return documentId && pending === false && syncing === false
    ? { documentId, status: "complete" }
    : {
        documentId: documentId ?? null,
        status: "unsettled",
        syncing: syncing === true,
      };
}
