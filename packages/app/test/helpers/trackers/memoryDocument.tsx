import type {
  DocumentRow,
  DocumentSnapshot,
  DocumentStore,
} from "@tearleads/client-sdk";
import { type RenderResult, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { DocumentContext } from "../../../src/stores/documents/DocumentsProvider";
import { DocumentRowHost } from "../documentRowHost";

/** A stored row with these fields, which records no writer. */
export function storedRow(
  id: string,
  fields: Record<string, string>,
): DocumentRow {
  return {
    createdAt: "",
    createdBy: "",
    createdByPeer: null,
    fieldEditors: {},
    fields,
    id,
    updatedAt: "",
    updatedBy: "",
    updatedByPeer: null,
  };
}

/**
 * Renders a document over a store that stays as it is: what the document tries
 * to write is listed in `writes`.
 */
export function renderMemoryDocument(
  document: ReactNode,
  shown: Pick<DocumentSnapshot, "documentKind" | "rows" | "structuredFields"> &
    Partial<DocumentSnapshot>,
): { view: RenderResult; writes: unknown[][] } {
  const writes: unknown[][] = [];
  const snapshot: DocumentSnapshot = {
    attachmentStatusBySlotId: {},
    attachmentStorageKeyBySlotId: {},
    attachments: [],
    canAttach: true,
    canWrite: true,
    currentAuthorId: "user-alice",
    documentId: "document-1",
    effectiveAccessLevel: "write",
    fieldValidationIssues: [],
    icon: null,
    ready: true,
    syncing: false,
    text: "",
    title: "",
    ...shown,
  };
  const record =
    (name: string) =>
    async (...written: unknown[]): Promise<void> => {
      writes.push([name, ...written]);
    };
  const store = {
    addRow: async (...written) => {
      await record("addRow")(...written);
      return "added";
    },
    getSnapshot: () => snapshot,
    removeRow: record("removeRow"),
    setStructuredFields: record("setStructuredFields"),
    subscribe: () => () => undefined,
    updateRowFields: record("updateRowFields"),
  } satisfies Partial<DocumentStore> as unknown as DocumentStore;
  const view = render(
    <DocumentContext.Provider value={store}>
      <DocumentRowHost>{document}</DocumentRowHost>
    </DocumentContext.Provider>,
  );
  return { view, writes };
}
