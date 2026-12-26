import type {
  DocumentAttachmentUpload,
  DocumentSummary,
  StoredDocumentKind,
} from "@tearleads/client-sdk";
import {
  type ExplorerDroppedFileImportLabels,
  importExplorerDroppedFiles,
} from "../../../src/stores/explorer/useExplorerDroppedFileImport";

export interface CreatedImportStore {
  attachments: DocumentAttachmentUpload[];
  containerId: string;
  initialDocumentKind: StoredDocumentKind;
  initialText: string;
  ready: boolean;
  localId: string;
  rows: Array<Record<string, string>>;
  // Field or row writes after open; the content must open as the birth.
  followUpWrites: number;
  structuredFields: Record<string, string | undefined>;
  syncRequests: number;
}

export interface CountingImportStore {
  localId: string;
  syncRequests: number;
}

const EXPLORER_TEST_IMPORT_LABELS: ExplorerDroppedFileImportLabels = {
  fileImportStoreNotReady: "Document store is not ready.",
  getFileImportFailureLog: (fileName: string) =>
    `Explorer: failed to import ${fileName}.`,
  getFileTooLargeError: (input: { fileName: string; maxByteLength: number }) =>
    `${input.fileName} is larger than ${(input.maxByteLength / 1024 / 1024).toFixed(1)} MB.`,
};

export function createDroppedTestFile(
  name: string,
  content: BlobPart,
  options: FilePropertyBag = {},
): File {
  return new File([content], name, {
    lastModified: Date.UTC(2026, 4, 29, 12, 0, 0),
    ...options,
  });
}

export function createNumberedTextFiles(count: number): File[] {
  return Array.from(
    { length: count },
    (_, index) =>
      new File([`Body ${index}`], `file-${index}.txt`, { type: "text/plain" }),
  );
}

export function createRecordingImportStoreFactory(
  createdStores: CreatedImportStore[],
) {
  return ({
    containerId,
    initialDocumentKind,
    initialRows,
    initialStructuredFields,
    initialText,
    localId,
  }: {
    containerId: string;
    initialDocumentKind: StoredDocumentKind;
    initialRows: ReadonlyArray<Readonly<Record<string, string>>>;
    initialStructuredFields: Readonly<Record<string, string>>;
    initialText: string;
    localId: string;
  }) => {
    const createdStore: CreatedImportStore = {
      attachments: [],
      containerId,
      followUpWrites: 0,
      initialDocumentKind,
      initialText,
      ready: false,
      localId,
      rows: initialRows.map((row) => ({ ...row })),
      structuredFields: { ...initialStructuredFields },
      syncRequests: 0,
    };
    createdStores.push(createdStore);

    return {
      addRow: async () => {
        createdStore.followUpWrites += 1;
        return "row";
      },
      attachFiles: (files: ReadonlyArray<DocumentAttachmentUpload>) => {
        createdStore.attachments.push(...files);
      },
      ensureInitialized: async () => true,
      getSnapshot: () => {
        const { fileName } = createdStore.structuredFields;
        return {
          attachmentStorageKeyBySlotId: {},
          documentId: null,
          documentKind: createdStore.initialDocumentKind,
          ready: createdStore.ready,
          title: fileName ?? createdStore.initialText ?? "Untitled",
        };
      },
      requestSync: () => {
        createdStore.syncRequests += 1;
      },
      setStructuredFields: async () => {
        createdStore.followUpWrites += 1;
      },
      setText: async (value: string) => {
        createdStore.ready = true;
        createdStore.initialText = value;
      },
    };
  };
}

// A minimal always-ready note store: abort/defer tests only count which stores
// the importer created and how often each one's sync was requested.
export function createCountingImportStoreFactory(
  createdStores: CountingImportStore[],
) {
  return ({ localId }: { localId: string }) => {
    const record: CountingImportStore = { localId, syncRequests: 0 };
    createdStores.push(record);
    let text = "";
    return {
      addRow: async () => "row-1",
      attachFiles: () => undefined,
      getSnapshot: () => ({
        attachmentStorageKeyBySlotId: {},
        documentId: null,
        documentKind: "note" as StoredDocumentKind,
        ready: true,
        title: text,
      }),
      requestSync: () => {
        record.syncRequests += 1;
      },
      setStructuredFields: async () => undefined,
      setText: async (value: string) => {
        text = value;
      },
    };
  };
}

type FullImportInput = Parameters<typeof importExplorerDroppedFiles>[0];

export function runDroppedFileImport(
  input: Omit<
    FullImportInput,
    | "containerId"
    | "createLocalId"
    | "labels"
    | "loadDocumentSummary"
    | "mergeDocumentSummary"
  > & {
    containerId?: string;
    createLocalId?: () => string;
    labels?: ExplorerDroppedFileImportLabels;
    loadDocumentSummary?: (localId: string) => Promise<DocumentSummary | null>;
    mergeDocumentSummary?: (nextDocument: DocumentSummary) => void;
  },
) {
  let nextLocalId = 0;
  return importExplorerDroppedFiles({
    ...input,
    containerId: input.containerId ?? "folder-1",
    createLocalId: input.createLocalId ?? (() => `local-${++nextLocalId}`),
    labels: input.labels ?? EXPLORER_TEST_IMPORT_LABELS,
    loadDocumentSummary: input.loadDocumentSummary ?? (async () => null),
    mergeDocumentSummary: input.mergeDocumentSummary ?? (() => undefined),
  });
}
