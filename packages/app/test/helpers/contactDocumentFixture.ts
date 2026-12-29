import { mock } from "bun:test";
import type {
  DocumentPeerWriterAttribution,
  DocumentRow,
  DocumentSnapshot,
  DocumentStore,
  EngineSliceView,
} from "@tearleads/client-sdk";
import { versionOf } from "./attributionReads";

export function contactSessionSlice(
  peerWriters: Readonly<Record<string, DocumentPeerWriterAttribution>>,
  rows: ReadonlyArray<DocumentRow> = [],
  versionVector = versionOf(["7", 5], ["9", 5]),
): EngineSliceView<"document-session"> {
  return {
    error: null,
    revision: 1,
    slice: "document-session",
    state: {
      attributionBaselinePeers: [],
      attributionSpans: [],
      containerIds: [],
      document: {
        attachments: [],
        documentKind: "contact",
        fields: { firstName: "Ada" },
        localId: "contact",
        rows: rows.map((row) => ({
          createdAt: row.createdAt || null,
          createdBy: row.createdBy || null,
          createdByPeer: row.createdByPeer,
          fieldEditors: Object.fromEntries(
            Object.entries(row.fieldEditors).filter(
              (entry): entry is [string, string] => entry[1] !== null,
            ),
          ),
          fields: row.fields,
          id: row.id,
          updatedAt: row.updatedAt || null,
          updatedBy: row.updatedBy || null,
          updatedByPeer: row.updatedByPeer,
        })),
        text: "",
        versionVector,
      },
      localId: "contact",
      peerWriters,
    },
    status: "ready",
  };
}

export function contactRow(
  id: string,
  fields: Record<string, string>,
): DocumentRow {
  return {
    id,
    fields,
    createdAt: "",
    createdBy: "untrusted",
    createdByPeer: null,
    updatedAt: "",
    updatedBy: "untrusted",
    updatedByPeer: null,
    fieldEditors: {},
  };
}

export function documentFixture(documentId: string | null = "contact-1") {
  let snapshot: DocumentSnapshot = {
    attachments: [],
    attachmentStatusBySlotId: {},
    attachmentStorageKeyBySlotId: {},
    canAttach: false,
    canWrite: true,
    currentAuthorId: null,
    documentId,
    documentKind: "contact",
    effectiveAccessLevel: "write",
    fieldValidationIssues: [],
    hasPendingLocalWrites: false,
    icon: null,
    ready: true,
    rows: [
      contactRow("home-id", {
        recordType: "postalAddress",
        label: "Home",
        street: "Explorer street",
      }),
    ],
    structuredFields: { firstName: "Ada" },
    syncing: false,
    text: "",
    title: "Ada",
    versionVector: versionOf(["7", 5], ["9", 5]),
  };
  const listeners = new Set<() => void>();
  const publish = (patch: Partial<DocumentSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  };
  const methods = {
    addRow: mock(async (fields: Record<string, string>) => {
      publish({ rows: [...snapshot.rows, contactRow("added-id", fields)] });
      return "added-id";
    }),
    updateRowFields: mock(async (id: string, patch: Record<string, string>) => {
      publish({
        rows: snapshot.rows.map((entry) =>
          entry.id === id
            ? { ...entry, fields: { ...entry.fields, ...patch } }
            : entry,
        ),
      });
    }),
    removeRow: mock(async (id: string) => {
      publish({ rows: snapshot.rows.filter((entry) => entry.id !== id) });
    }),
    hasUnsavedLocalEdits: mock(() => false),
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    attachFiles: () => undefined,
    removeAttachment: () => undefined,
    replaceAttachment: async () => undefined,
    requestSync: () => undefined,
    relink: async () => null,
    setStructuredFields: async () => undefined,
    setText: async () => undefined,
  };
  return { methods, publish, store: methods as unknown as DocumentStore };
}
