import { expect, spyOn, test } from "bun:test";
import {
  createDocument,
  encodeVersionVector,
  exportFullHistorySnapshot,
  exportUpdatesSince,
  getTextValue,
  getUpdateVersionVectors,
  versionVectorsEqual,
} from "@tearleads/loro";
import { validateDocumentSyncUpdateImports } from "../../../../data/documents/shared/sync/documentSyncImportVerdicts";
import type { DecryptedDocumentSyncUpdate } from "../../../../data/documents/shared/sync/documentSyncTypes";
import { processLoroRuntimeFailures } from "../../../../data/documents/shared/sync/loroRuntimeFailureLedger";
import { createDomainScope } from "../../../../data/shared/domainScope";
import type { ExecSql } from "../../../../data/sqlite/sqlSchema";
import type { DocumentRecord } from "../../../../workflows/documents";
import type { DocumentStoreState, DocumentSyncAttempt } from "../state";
import { captureDocumentStoreSyncGeneration } from "./syncGeneration";
import {
  applyIncomingSyncedUpdates,
  importSyncedDocumentUpdates,
} from "./syncUpdateImport";

async function updateFailingWith(
  failure: Error,
): Promise<DecryptedDocumentSyncUpdate> {
  const source = await createDocument("live-import-source");
  source.getText("text").update("judged");
  source.commit();
  const data = exportUpdatesSince(source, undefined);
  source.free();
  return {
    id: crypto.randomUUID(),
    ...getUpdateVersionVectors(data),
    get updateData(): Uint8Array {
      throw failure;
    },
  };
}

test("a runtime failure applying a judged page marks the process as failed", async () => {
  const noted = spyOn(
    processLoroRuntimeFailures,
    "noteUnattributedFailure",
  ).mockImplementation(() => undefined);
  const document = await createDocument("live-import-reader");
  try {
    const trap = new WebAssembly.RuntimeError("unreachable");
    const trapped = await updateFailingWith(trap);
    expect(() => importSyncedDocumentUpdates(document, [trapped])).toThrow(
      trap,
    );
    expect(noted).toHaveBeenCalledTimes(1);

    // Any other failure says nothing about the module.
    const other = new Error("not the runtime");
    const failing = await updateFailingWith(other);
    expect(() => importSyncedDocumentUpdates(document, [failing])).toThrow(
      other,
    );
    expect(noted).toHaveBeenCalledTimes(1);
  } finally {
    noted.mockRestore();
    document.free();
  }
});

test("a snapshot payload served as a sync update is void", async () => {
  const author = await createDocument("snapshot-update-author");
  author.getText("text").update("snapshot body");
  author.commit();
  const snapshot = exportFullHistorySnapshot(author);
  const snapshotId = crypto.randomUUID();
  const coldReader = await createDocument("snapshot-update-reader");

  const { voided } = await validateDocumentSyncUpdateImports({
    currentDocument: coldReader,
    decryptedUpdates: [
      {
        id: snapshotId,
        ...getUpdateVersionVectors(snapshot),
        updateData: snapshot,
      },
    ],
  });

  expect(voided.map((entry) => entry.updateId)).toEqual([snapshotId]);
  expect(voided[0]?.stage).toBe("loro_metadata");
  expect(String(voided[0]?.error.message)).toContain(
    "Document update payload is not an update blob",
  );
  expect(getTextValue(coldReader)).toBe("");
});

test("a stale identity response cannot import updates or advance coverage", async () => {
  const currentDoc = await createDocument("current-identity-reader");
  const currentVersion = encodeVersionVector(currentDoc);
  const oldRemote = await createDocument("old-identity-writer");
  oldRemote.getText("text").update("old remote content");
  oldRemote.commit();
  const updateData = exportUpdatesSince(oldRemote, undefined);
  const updateVectors = getUpdateVersionVectors(updateData);
  const state = {
    pendingBaseVersion: currentVersion,
    record: { documentId: "new-document-id" },
  } as DocumentStoreState;
  const requestRecord = {
    documentId: "old-document-id",
  } as DocumentRecord;
  const syncAttempt = {
    outgoingUpdateCount: 0,
    synced: {
      decryptedUpdates: [
        {
          id: "old-update-id",
          ...updateVectors,
          updateData,
        },
      ],
      plan: { documentId: "old-document-id" },
    },
  } as unknown as DocumentSyncAttempt;

  const result = applyIncomingSyncedUpdates(
    state,
    currentDoc,
    requestRecord,
    syncAttempt,
  );

  expect(result).toBe(currentDoc);
  expect(getTextValue(currentDoc)).toBe("");
  expect(versionVectorsEqual(state.pendingBaseVersion, currentVersion)).toBe(
    true,
  );
});

test("a pre-rotation response cannot overwrite a same-id security context", async () => {
  const currentDoc = await createDocument("rotated-identity-reader");
  const currentVersion = encodeVersionVector(currentDoc);
  const requestRecord = {
    accessEpoch: 1,
    accessStateHash: "old-access-state",
    containerId: "old-container",
    contentKeyBundle: "old-content-key-bundle",
    documentId: "same-document-id",
    documentKekTargets: "old-kek-targets",
    documentManifestBundle: "old-manifest",
    id: "local-id",
  } as DocumentRecord;
  const state = {
    pendingBaseVersion: currentVersion,
    record: {
      ...requestRecord,
      accessEpoch: 2,
      accessStateHash: "new-access-state",
      containerId: "new-container",
      contentKeyBundle: "new-content-key-bundle",
      documentKekTargets: "new-kek-targets",
      documentManifestBundle: "new-manifest",
    },
  } as DocumentStoreState;
  const oldRemote = await createDocument("pre-rotation-writer");
  oldRemote.getText("text").update("pre-rotation content");
  oldRemote.commit();
  const updateData = exportUpdatesSince(oldRemote, undefined);
  const syncAttempt = {
    outgoingUpdateCount: 0,
    synced: {
      decryptedUpdates: [
        {
          id: "pre-rotation-update-id",
          ...getUpdateVersionVectors(updateData),
          updateData,
        },
      ],
      plan: { documentId: "same-document-id" },
    },
  } as unknown as DocumentSyncAttempt;

  const result = applyIncomingSyncedUpdates(
    state,
    currentDoc,
    requestRecord,
    syncAttempt,
  );

  expect(result).toBe(currentDoc);
  expect(getTextValue(currentDoc)).toBe("");
  expect(versionVectorsEqual(state.pendingBaseVersion, currentVersion)).toBe(
    true,
  );
});

test("a response from a replaced document generation cannot import", async () => {
  const currentDoc = await createDocument("generation-response-reader");
  const currentVersion = encodeVersionVector(currentDoc);
  const requestRecord = {
    accessEpoch: 1,
    containerId: "container-id",
    documentId: "document-id",
    id: "local-id",
  } as DocumentRecord;
  const state = {
    doc: currentDoc,
    pendingBaseVersion: currentVersion,
    record: requestRecord,
    resolveProjectionUserKey: async () => null,
    runtime: {
      infra: { execSql: (async () => []) as ExecSql },
      state: { domainScope: createDomainScope() },
    },
  } as unknown as DocumentStoreState;
  const generation = captureDocumentStoreSyncGeneration(state, currentDoc);
  expect(generation).not.toBeNull();
  if (!generation) return;

  const oldRemote = await createDocument("generation-response-writer");
  oldRemote.getText("text").update("stale generation content");
  oldRemote.commit();
  const updateData = exportUpdatesSince(oldRemote, undefined);
  const syncAttempt = {
    outgoingUpdateCount: 0,
    synced: {
      decryptedUpdates: [
        {
          id: "stale-generation-update",
          ...getUpdateVersionVectors(updateData),
          updateData,
        },
      ],
      plan: { documentId: "document-id" },
    },
  } as unknown as DocumentSyncAttempt;
  state.doc = await createDocument("replacement-generation-reader");

  const result = applyIncomingSyncedUpdates(
    state,
    currentDoc,
    requestRecord,
    syncAttempt,
    generation,
  );

  expect(result).toBe(currentDoc);
  expect(getTextValue(currentDoc)).toBe("");
  expect(versionVectorsEqual(state.pendingBaseVersion, currentVersion)).toBe(
    true,
  );
});
