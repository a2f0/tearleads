import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportFullHistorySnapshot,
  getTextValue,
} from "@tearleads/loro";
import { DATABASE_TRANSACTION_BUSY_MESSAGE } from "@tearleads/sqlite-worker/types";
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
import { setDocumentStoreIcon } from "../icon/iconMutation";
import { setDocumentStructuredFields, setDocumentText } from "../mutations";
import { subscribeToDocumentStore } from "../state";
import { captureDocumentStoreSyncGeneration } from "../sync/syncGeneration";
import { reloadDocumentFromDurableHistory } from "./durableDocumentReload";
import { restoreDocumentStoreContent } from "./restoreContent";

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

test("text write retries cleanly when a busy refusal races a superseded reload", async () => {
  const loggedErrors: Array<{ cause: unknown; message: string | Error }> = [];
  let holdHistory = false;
  let failNextProjectionTableBusy = true;
  let busyTriggered = false;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const env = await openSupersededReloadFixture({
    logError: (message, cause) => {
      loggedErrors.push({ cause, message });
    },
    name: "superseded-reload-text-busy",
    onSqlStatement: (sql) => {
      if (failNextProjectionTableBusy && sql.includes("superseded_busy_proj")) {
        failNextProjectionTableBusy = false;
        busyTriggered = true;
        throw new Error(DATABASE_TRANSACTION_BUSY_MESSAGE);
      }
    },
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
    // Install a fresh projector registry before starting the reload so
    // setDocumentText's pre-save projection ensure queues behind the reload on
    // the SQL lock and throws a raw busy refusal right after the replacement
    // doc installs.
    const previousProjectors = env.state.runtime.infra.documentProjectors;
    env.state.runtime = {
      ...env.state.runtime,
      infra: {
        ...env.state.runtime.infra,
        documentProjectors: {
          ...previousProjectors,
          getClientProjectionTables: () => [
            ...previousProjectors.getClientProjectionTables(),
            {
              createSql:
                "CREATE TABLE IF NOT EXISTS superseded_busy_proj (id TEXT PRIMARY KEY)",
              name: "superseded_busy_proj",
            },
          ],
        },
      },
    };
    const gen = captureDocumentStoreSyncGeneration(env.state, env.initialDoc);
    if (!gen) throw new Error("Expected live generation");
    holdHistory = true;
    const reloaded = reloadDocumentFromDurableHistory({
      expectedGeneration: gen,
      preserveQueuedWritesWhenIdentityMatches: true,
      state: env.state,
    });
    await entered.promise;

    const write = setDocumentText(
      env.state,
      noopSchedule,
      "survives busy reload",
    );
    expect(await flushMicrotasksUntil(() => env.state.unsavedLocalEdits)).toBe(
      true,
    );
    release.resolve();
    expect((await Promise.all([reloaded, write]))[0]).toBe(true);

    expect(busyTriggered).toBe(true);
    expect(loggedErrors).toEqual([]);
    expect(env.state.doc).not.toBe(env.initialDoc);
    if (!env.state.doc) throw new Error("Expected replacement doc");
    expect(getTextValue(env.state.doc)).toBe("survives busy reload");
    expect(env.state.snapshot.text).toBe("survives busy reload");
    expect((await env.reopen()).snapshot.text).toBe("survives busy reload");
  } finally {
    release.resolve();
    env.close();
  }
});

for (const kind of ["icon", "restore"] as const) {
  test(`${kind} write retries when a superseded busy retry races a reload`, async () => {
    const loggedErrors: Array<{ cause: unknown; message: string | Error }> = [];
    let failNextCommitBusy = false;
    let finalizeRef: (() => Promise<unknown>) | null = null;
    let reloadPromise: Promise<unknown> | null = null;

    const env = await openSupersededReloadFixture({
      logError: (message, cause) => {
        loggedErrors.push({ cause, message });
      },
      name: `superseded-reload-${kind}-busy`,
      wrapPersistence: (base) => ({
        ...base,
        async commitDocumentMutation(...args) {
          if (failNextCommitBusy) {
            failNextCommitBusy = false;
            if (!finalizeRef) throw new Error("Expected finalize reference");
            // Queue the superseded reload immediately so it installs the
            // replacement doc during retryWhileDatabaseBusy's backoff.
            reloadPromise = finalizeRef();
            throw new Error(DATABASE_TRANSACTION_BUSY_MESSAGE);
          }
          return base.commitDocumentMutation(...args);
        },
      }),
    });
    finalizeRef = env.finalize;

    try {
      failNextCommitBusy = true;
      const saved =
        kind === "icon"
          ? await setDocumentStoreIcon(
              env.state,
              noopSchedule,
              "phosphor:sparkle",
            )
          : await restoreDocumentStoreContent(env.state, noopSchedule, {
              rows: [],
              structuredFields: {},
              text: "restored after busy reload",
            });
      await reloadPromise;

      expect(saved).toBe(true);
      expect(loggedErrors).toEqual([]);
      expect(env.state.doc).not.toBe(env.initialDoc);
      if (kind === "icon") {
        expect(env.state.snapshot.icon).toBe("phosphor:sparkle");
        expect((await env.reopen()).snapshot.icon).toBe("phosphor:sparkle");
      } else {
        if (!env.state.doc) throw new Error("Expected replacement doc");
        expect(getTextValue(env.state.doc)).toBe("restored after busy reload");
        expect(env.state.snapshot.text).toBe("restored after busy reload");
        expect((await env.reopen()).snapshot.text).toBe(
          "restored after busy reload",
        );
      }
    } finally {
      env.close();
    }
  });
}

test("a throwing store subscriber during superseded reload does not wedge the SQL mutex", async () => {
  const env = await openSupersededReloadFixture({
    name: "superseded-reload-throwing-subscriber",
  });

  try {
    // Advance SQLite from a second store view so the superseded reload stages
    // a distinct snapshot and notifies listeners after releasing the SQL lock.
    const otherPane = await env.reopen();
    await setDocumentText(otherPane, noopSchedule, "other pane edit");

    let throwOnReload = true;
    const unsubscribe = subscribeToDocumentStore(env.state, () => {
      if (throwOnReload) {
        throwOnReload = false;
        throw new Error("subscriber boom");
      }
    });

    await expect(env.finalize()).rejects.toThrow("subscriber boom");
    unsubscribe();

    expect(env.state.doc).not.toBe(env.initialDoc);
    expect(env.state.snapshot.text).toBe("other pane edit");
    await setDocumentText(env.state, noopSchedule, "works after throw");
    if (!env.state.doc) throw new Error("Expected live replacement doc");
    expect(getTextValue(env.state.doc)).toBe("works after throw");
    expect(env.state.snapshot.text).toBe("works after throw");
    expect((await env.reopen()).snapshot.text).toBe("works after throw");
  } finally {
    env.close();
  }
});
