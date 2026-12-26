import { expect, test } from "bun:test";
import {
  blobByteSourceInputLength,
  type DocumentSummary,
  type StoredDocumentKind,
} from "@tearleads/client-sdk";
import {
  type CreatedImportStore,
  createDroppedTestFile,
  createRecordingImportStoreFactory,
  runDroppedFileImport,
} from "../../../test/helpers/explorer-store/droppedFileImportFixtures";
import { BINARY_FILE_IMPORT_MAX_BYTES } from "../../document-types/importers";

const TEXT_ENCODER = new TextEncoder();

function createFailingTextFile(name: string, error: Error): File {
  const file = createDroppedTestFile(name, "x", { type: "text/plain" });
  Object.defineProperty(file, "text", {
    value: async () => {
      throw error;
    },
  });

  return file;
}

function createOversizedFile(input: {
  name: string;
  size: number;
  type: string;
}): File {
  const file = createDroppedTestFile(input.name, "", { type: input.type });
  Object.defineProperty(file, "arrayBuffer", {
    value: async () => {
      throw new Error("Oversized files should not be read.");
    },
  });
  Object.defineProperty(file, "size", { value: input.size });
  Object.defineProperty(file, "text", {
    value: async () => {
      throw new Error("Oversized files should not be read.");
    },
  });

  return file;
}

function createSummary(
  localId: string,
  containerId: string,
  documentKind: StoredDocumentKind = "note",
): DocumentSummary {
  return {
    id: localId,
    containerId,
    documentId: null,
    documentKind,
    title: `Persisted ${localId}`,
    updatedAt: "2026-05-18T12:00:00.000Z",
  };
}

test("dropped file import initializes notes and merges persisted summaries", async () => {
  const createdStores: CreatedImportStore[] = [];
  const merged: DocumentSummary[] = [];
  const progress: Array<{
    completedCount: number;
    failedCount: number;
    importedCount: number;
    totalCount: number;
  }> = [];
  const localIds = ["local-a", "local-b"];

  const result = await runDroppedFileImport({
    createDocumentStore: createRecordingImportStoreFactory(createdStores),
    createLocalId: () => {
      const nextLocalId = localIds.shift();
      if (!nextLocalId) {
        throw new Error("No local id available.");
      }

      return nextLocalId;
    },
    files: [
      createDroppedTestFile("a.txt", "Alpha", { type: "text/plain" }),
      createDroppedTestFile("contacts.csv", "Beta", { type: "text/csv" }),
    ],
    loadDocumentSummary: async (localId) => createSummary(localId, "folder-1"),
    mergeDocumentSummary: (summary) => {
      merged.push(summary);
    },
    onProgress: (nextProgress) => {
      progress.push(nextProgress);
    },
  });

  expect(result.importedCount).toBe(2);
  expect(result.failedCount).toBe(0);
  expect(result.aborted).toBe(false);
  expect(result.importedDocuments.map((document) => document.id)).toEqual([
    "local-a",
    "local-b",
  ]);
  expect(merged.map((document) => document.title)).toEqual([
    "Persisted local-a",
    "Persisted local-b",
  ]);
  expect(
    createdStores.map((store) => ({
      attachments: store.attachments.length,
      containerId: store.containerId,
      initialDocumentKind: store.initialDocumentKind,
      initialText: store.initialText,
      localId: store.localId,
      followUpWrites: store.followUpWrites,
      syncRequests: store.syncRequests,
    })),
  ).toEqual([
    {
      attachments: 0,
      containerId: "folder-1",
      initialDocumentKind: "note",
      initialText: "Alpha",
      localId: "local-a",
      followUpWrites: 0,
      syncRequests: 1,
    },
    {
      attachments: 0,
      containerId: "folder-1",
      initialDocumentKind: "note",
      initialText: "Beta",
      localId: "local-b",
      followUpWrites: 0,
      syncRequests: 1,
    },
  ]);
  expect(progress.at(0)).toEqual({
    completedCount: 0,
    failedCount: 0,
    importedCount: 0,
    totalCount: 2,
  });
  expect(progress.at(-1)).toEqual({
    completedCount: 2,
    failedCount: 0,
    importedCount: 2,
    totalCount: 2,
  });
});

test("dropped file import creates file document types with original attachments", async () => {
  const createdStores: CreatedImportStore[] = [];

  const result = await runDroppedFileImport({
    createDocumentStore: createRecordingImportStoreFactory(createdStores),
    files: [
      createDroppedTestFile("dl_front.jpeg", TEXT_ENCODER.encode("jpeg"), {
        type: "image/jpeg",
      }),
      createDroppedTestFile(
        "Skiff_Whitepaper_2023.pdf",
        TEXT_ENCODER.encode("pdf"),
        {
          type: "application/pdf",
        },
      ),
      createDroppedTestFile("sample.mp3", TEXT_ENCODER.encode("mp3"), {
        type: "audio/mpeg",
      }),
      createDroppedTestFile("archive.bin", TEXT_ENCODER.encode("bin"), {
        type: "application/octet-stream",
      }),
    ],
  });

  expect(result.importedCount).toBe(4);
  expect(result.failedCount).toBe(0);
  expect(
    result.importedDocuments.map((document) => document.documentKind),
  ).toEqual(["image", "pdf", "audio", "generic_file"]);
  const createdStoresByKind = [...createdStores].sort((left, right) =>
    left.initialDocumentKind.localeCompare(right.initialDocumentKind),
  );
  expect(
    createdStoresByKind.map((store) => {
      const { fileName } = store.structuredFields;
      return {
        attachmentName: store.attachments[0]?.name,
        attachmentType: store.attachments[0]?.mimeType,
        initialDocumentKind: store.initialDocumentKind,
        initialText: store.initialText,
        followUpWrites: store.followUpWrites,
        title: fileName,
      };
    }),
  ).toEqual([
    {
      attachmentName: "sample.mp3",
      attachmentType: "audio/mpeg",
      initialDocumentKind: "audio",
      initialText: "",
      followUpWrites: 0,
      title: "sample.mp3",
    },
    {
      attachmentName: "archive.bin",
      // An unrecognized extension with a generic application/octet-stream
      // declared type infers to no MIME type (null) rather than echoing back
      // the placeholder octet-stream that inferMimeType deliberately rejects.
      attachmentType: null,
      initialDocumentKind: "generic_file",
      initialText: "",
      followUpWrites: 0,
      title: "archive.bin",
    },
    {
      attachmentName: "dl_front.jpeg",
      attachmentType: "image/jpeg",
      initialDocumentKind: "image",
      initialText: "",
      followUpWrites: 0,
      title: "dl_front.jpeg",
    },
    {
      attachmentName: "Skiff_Whitepaper_2023.pdf",
      attachmentType: "application/pdf",
      initialDocumentKind: "pdf",
      initialText: "",
      followUpWrites: 0,
      title: "Skiff_Whitepaper_2023.pdf",
    },
  ]);
});

test("dropped file import creates env file documents without attachments", async () => {
  const createdStores: CreatedImportStore[] = [];

  const result = await runDroppedFileImport({
    createDocumentStore: createRecordingImportStoreFactory(createdStores),
    files: [
      createDroppedTestFile(".env", "API_TOKEN=secret\nexport DEBUG=true", {
        type: "text/plain",
      }),
    ],
  });

  expect(result.importedCount).toBe(1);
  expect(result.failedCount).toBe(0);
  expect(result.importedDocuments[0]).toMatchObject({
    documentKind: "env_file",
    title: ".env",
  });
  expect(createdStores).toHaveLength(1);
  expect(createdStores[0]).toMatchObject({
    attachments: [],
    initialDocumentKind: "env_file",
    initialText: "",
    rows: [
      { key: "API_TOKEN", value: "secret" },
      { key: "DEBUG", value: "true" },
    ],
    followUpWrites: 0,
    structuredFields: {
      fileName: ".env",
    },
  });
});

test("dropped file import keeps going when one file fails", async () => {
  const errors: string[] = [];
  const merged: DocumentSummary[] = [];
  const createdStores: CreatedImportStore[] = [];

  const result = await runDroppedFileImport({
    createDocumentStore: createRecordingImportStoreFactory(createdStores),
    files: [
      createDroppedTestFile("ok.txt", "Imported", { type: "text/plain" }),
      createFailingTextFile("bad.txt", new Error("read failed")),
    ],
    loadDocumentSummary: async (localId) => createSummary(localId, "folder-1"),
    logError: (message) => {
      errors.push(message);
    },
    mergeDocumentSummary: (summary) => {
      merged.push(summary);
    },
  });

  expect(result.importedCount).toBe(1);
  expect(result.failedCount).toBe(1);
  expect(merged.map((document) => document.id)).toEqual(["local-1"]);
  expect(createdStores).toHaveLength(1);
  expect(errors).toEqual(["Explorer: failed to import bad.txt."]);
});

test("dropped file import applies the text size limit before reading text", async () => {
  const errors: string[] = [];
  let localIdCount = 0;
  let storeCount = 0;

  const result = await runDroppedFileImport({
    createDocumentStore: () => {
      storeCount += 1;
      throw new Error("Oversized files should not create stores.");
    },
    createLocalId: () => `local-${++localIdCount}`,
    files: [
      createOversizedFile({
        name: "large.txt",
        size: 6 * 1024 * 1024,
        type: "text/plain",
      }),
    ],
    loadDocumentSummary: async (localId) => createSummary(localId, "folder-1"),
    logError: (message, cause) => {
      errors.push(
        `${message} ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    },
  });

  expect(result.importedCount).toBe(0);
  expect(result.failedCount).toBe(1);
  expect(localIdCount).toBe(0);
  expect(storeCount).toBe(0);
  expect(errors).toEqual([
    "Explorer: failed to import large.txt. large.txt is larger than 5.0 MB.",
  ]);
});

test("dropped file import accepts binary attachments through 1 GiB", async () => {
  const createdStores: CreatedImportStore[] = [];
  const errors: string[] = [];

  const result = await runDroppedFileImport({
    createDocumentStore: createRecordingImportStoreFactory(createdStores),
    files: [
      createOversizedFile({
        name: "one-gib.mp3",
        size: BINARY_FILE_IMPORT_MAX_BYTES,
        type: "audio/mpeg",
      }),
      createOversizedFile({
        name: "huge.mp3",
        size: BINARY_FILE_IMPORT_MAX_BYTES + 1,
        type: "audio/mpeg",
      }),
    ],
    logError: (message, cause) => {
      errors.push(
        `${message} ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    },
  });

  expect(result.importedCount).toBe(1);
  expect(result.failedCount).toBe(1);
  expect(createdStores[0]?.initialDocumentKind).toBe("audio");
  const boundaryAttachment = createdStores[0]?.attachments[0]?.bytes;
  expect(
    boundaryAttachment && blobByteSourceInputLength(boundaryAttachment),
  ).toBe(BINARY_FILE_IMPORT_MAX_BYTES);
  expect(errors).toEqual([
    "Explorer: failed to import huge.mp3. huge.mp3 is larger than 1024.0 MB.",
  ]);
});
