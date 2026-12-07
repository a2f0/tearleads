import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportFullHistorySnapshot,
  getTextValue,
} from "@tearleads/loro";
import {
  flushMicrotasksUntil,
  noopSchedule,
  openSupersededReloadFixture,
} from "../../../../../test/helpers/stores/supersededDocumentReload";
import { createMemoryBlobStore } from "../../../../data/blobs/memoryBlobStore";
import { getDocumentAttachments } from "../../../../data/documents/documentContent";
import { sqlDocumentsPersistence } from "../../../../data/persistence/documents/documentsPersistence";
import { DocumentRecordRepository } from "../../../../data/persistence/documents/records";
import { attachFilesToDocumentStore } from "../attachments";
import { setDocumentStructuredFields, setDocumentText } from "../mutations";
import { captureDocumentStoreSyncGeneration } from "../sync/syncGeneration";
import { reloadDocumentFromDurableHistory } from "./durableDocumentReload";

test("superseded reload rolls back an in-flight write when access was revoked to read-only", async () => {
  let holdHistory = false;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const env = await openSupersededReloadFixture({
    name: "superseded-reload-revoked",
    wrapPersistence: (base) => ({
      ...base,
      async loadDocumentWithHistoryRestoreState(...args) {
        if (holdHistory) {
          holdHistory = false;
          entered.resolve();
          await release.promise;
        }
        return base.loadDocumentWithHistoryRestoreState(...args);
      },
    }),
  });

  try {
    const durable = await sqlDocumentsPersistence.loadDocument(
      env.execSql,
      env.localId,
    );
    if (!durable) throw new Error("Expected durable record");
    await sqlDocumentsPersistence.saveDocument(env.execSql, {
      ...durable,
      effectiveAccessLevel: "read",
    });

    holdHistory = true;
    const finalized = env.finalize();
    await entered.promise;

    const edit = setDocumentText(env.state, noopSchedule, "revoked edit");
    expect(await flushMicrotasksUntil(() => env.state.unsavedLocalEdits)).toBe(
      true,
    );
    release.resolve();

    await Promise.all([finalized, edit]);
    if (!env.state.doc) throw new Error("Expected live document");
    expect(getTextValue(env.state.doc)).toBe("survives key a");
    expect(env.state.snapshot.text).toBe("survives key a");
    expect(env.state.snapshot.canWrite).toBe(false);
    expect(env.state.pendingLocalWrites).toBe(0);
    expect(
      (await sqlDocumentsPersistence.loadDocument(env.execSql, env.localId))
        ?.text,
    ).toBe("survives key a");
  } finally {
    release.resolve();
    env.close();
  }
});

test("superseded reload drops an in-flight write on identity replacement", async () => {
  let holdHistory = false;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const env = await openSupersededReloadFixture({
    name: "superseded-reload-identity-change",
    wrapPersistence: (base) => ({
      ...base,
      async loadDocumentWithHistoryRestoreState(...args) {
        if (holdHistory) {
          holdHistory = false;
          entered.resolve();
          await release.promise;
        }
        return base.loadDocumentWithHistoryRestoreState(...args);
      },
    }),
  });

  try {
    const replacement = await createDocument("replacement-identity-doc");
    replacement.getText("text").update("replacement doc");
    replacement.commit();
    const replacementVersion = encodeVersionVector(replacement);
    const durable = await sqlDocumentsPersistence.loadDocument(
      env.execSql,
      env.localId,
    );
    if (!durable) throw new Error("Expected durable record");
    // Clear the old identity's pending updates and history tail when installing
    // the replacement identity's durable checkpoint.
    await new DocumentRecordRepository(env.execSql).deleteDocumentHistory({
      appKind: "documents",
      localId: env.localId,
    });
    await sqlDocumentsPersistence.saveDocument(env.execSql, {
      ...durable,
      accessEpoch: durable.accessEpoch + 1,
      documentId: "replacement-doc-id",
      pendingBaseVersion: replacementVersion,
      snapshotEndVersion: replacementVersion,
      text: "replacement doc",
    });
    await sqlDocumentsPersistence.replaceHistoryCheckpoint(env.execSql, {
      coveredTailIds: [],
      endVersionVector: replacementVersion,
      force: true,
      localId: env.localId,
      snapshot: bytesToBase64(exportFullHistorySnapshot(replacement)),
    });
    replacement.free();

    const generationBefore = env.state.localWriteGeneration;
    holdHistory = true;
    const finalized = env.finalize();
    await entered.promise;

    const edit = setDocumentText(env.state, noopSchedule, "old identity edit");
    expect(await flushMicrotasksUntil(() => env.state.unsavedLocalEdits)).toBe(
      true,
    );
    release.resolve();

    await Promise.all([finalized, edit]);
    expect(env.state.localWriteGeneration).toBe(generationBefore + 1);
    expect(env.state.record?.documentId).toBe("replacement-doc-id");
    if (!env.state.doc) throw new Error("Expected replacement live document");
    expect(getTextValue(env.state.doc)).toBe("replacement doc");
    expect(env.state.snapshot.text).toBe("replacement doc");
  } finally {
    release.resolve();
    env.close();
  }
});

test("superseded reload respects caller stillCurrent guard and drops mid-stage attachments", async () => {
  let holdHistory = false;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let holdAttachStage = false;
  const attachStaged = Promise.withResolvers<void>();
  const releaseAttachStage = Promise.withResolvers<void>();
  const baseBlobStore = createMemoryBlobStore();
  const blobStore = {
    ...baseBlobStore,
    async writeByteSource(
      ...args: Parameters<typeof baseBlobStore.writeByteSource>
    ) {
      if (holdAttachStage) {
        holdAttachStage = false;
        attachStaged.resolve();
        await releaseAttachStage.promise;
      }
      return baseBlobStore.writeByteSource(...args);
    },
  };

  const env = await openSupersededReloadFixture({
    blobStore,
    name: "superseded-reload-guard-and-attach",
    wrapPersistence: (base) => ({
      ...base,
      async loadDocumentWithHistoryRestoreState(...args) {
        if (holdHistory) {
          holdHistory = false;
          entered.resolve();
          await release.promise;
        }
        return base.loadDocumentWithHistoryRestoreState(...args);
      },
    }),
  });

  try {
    let guardOpen = true;
    holdHistory = true;
    const finalized = env.finalize();
    await entered.promise;

    const guarded = setDocumentStructuredFields(
      env.state,
      noopSchedule,
      "contact",
      { firstName: "Expired" },
      { stillCurrent: () => guardOpen },
    );
    expect(await flushMicrotasksUntil(() => env.state.unsavedLocalEdits)).toBe(
      true,
    );
    guardOpen = false;
    release.resolve();

    await Promise.all([finalized, guarded]);
    expect(env.state.snapshot.structuredFields).toEqual({});

    // An attachment mid-stage when a reload installs is dropped, not carried.
    const docAfterFirst = env.state.doc;
    if (!docAfterFirst) throw new Error("Expected live store after reload");
    const gen = captureDocumentStoreSyncGeneration(env.state, docAfterFirst);
    if (!gen) throw new Error("Expected generation after reload");
    holdAttachStage = true;
    const attachPromise = attachFilesToDocumentStore(env.state, noopSchedule, [
      {
        bytes: new Uint8Array([1, 2, 3]),
        mimeType: "application/octet-stream",
        name: "unstaged.bin",
      },
    ]);
    await attachStaged.promise;
    expect(getDocumentAttachments(docAfterFirst)).toHaveLength(1);
    expect(
      await reloadDocumentFromDurableHistory({
        expectedGeneration: gen,
        preserveQueuedWritesWhenIdentityMatches: true,
        state: env.state,
      }),
    ).toBe(true);
    releaseAttachStage.resolve();
    await attachPromise;
    if (!env.state.doc) throw new Error("Expected replacement doc");
    expect(getDocumentAttachments(env.state.doc)).toEqual([]);
  } finally {
    release.resolve();
    releaseAttachStage.resolve();
    env.close();
  }
});
