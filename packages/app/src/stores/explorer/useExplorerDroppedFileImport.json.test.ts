import { expect, test } from "bun:test";
import {
  type CreatedImportStore,
  createDroppedTestFile,
  createRecordingImportStoreFactory,
  runDroppedFileImport,
} from "../../../test/helpers/explorer-store/droppedFileImportFixtures";

test("dropped file import creates JSON documents with raw text and filename metadata", async () => {
  const createdStores: CreatedImportStore[] = [];
  const jsonText = '{\n  "enabled": true\n}';

  const result = await runDroppedFileImport({
    createDocumentStore: createRecordingImportStoreFactory(createdStores),
    files: [
      createDroppedTestFile("config.json", jsonText, {
        type: "application/json",
      }),
    ],
  });

  expect(result.importedCount).toBe(1);
  expect(result.failedCount).toBe(0);
  expect(result.importedDocuments[0]).toMatchObject({
    documentKind: "json_file",
    title: "config.json",
  });
  expect(createdStores).toEqual([
    {
      attachments: [],
      containerId: "folder-1",
      initialDocumentKind: "json_file",
      initialText: jsonText,
      localId: "local-1",
      ready: true,
      rows: [],
      followUpWrites: 0,
      structuredFields: {
        fileName: "config.json",
      },
      syncRequests: 1,
    },
  ]);
});
