import { expect, test } from "bun:test";
import { getTextValue } from "@tearleads/loro";
import {
  flushMicrotasksUntil,
  noopSchedule,
  openSupersededReloadFixture,
} from "../../../../../test/helpers/stores/supersededDocumentReload";
import { createMemoryBlobStore } from "../../../../data/blobs/memoryBlobStore";
import { sqlDocumentsPersistence } from "../../../../data/persistence/documents/documentsPersistence";
import { attachFilesToDocumentStore } from "../attachments";
import { setDocumentStoreIcon } from "../icon/iconMutation";
import { setDocumentStructuredFields, setDocumentText } from "../mutations";
import { addRowToDocumentStore } from "../rows";
import type { DocumentStoreState } from "../state";
import { captureDocumentStoreSyncGeneration } from "../sync/syncGeneration";
import { reloadDocumentFromDurableHistory } from "./durableDocumentReload";
import { restoreDocumentStoreContent } from "./restoreContent";

type ReloadPausePoint =
  | "before-load-document"
  | "during-history-load"
  | "after-history-load"
  | "write-paused-before-commit";

for (const pausePoint of [
  "before-load-document",
  "during-history-load",
  "after-history-load",
  "write-paused-before-commit",
] as const satisfies readonly ReloadPausePoint[]) {
  test(`superseded reload keeps a keystroke across interleaving (${pausePoint})`, async () => {
    let intercepting = false;
    let holdWriteCommit = false;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const writeBeforeCommit = Promise.withResolvers<void>();
    const releaseWriteCommit = Promise.withResolvers<void>();
    let afterHistoryEdit: Promise<void> | null = null;
    let stateRef: DocumentStoreState | null = null;

    const env = await openSupersededReloadFixture({
      name: `superseded-reload-${pausePoint}`,
      wrapPersistence: (base) => ({
        ...base,
        async commitDocumentMutation(...args) {
          if (holdWriteCommit) {
            holdWriteCommit = false;
            writeBeforeCommit.resolve();
            await releaseWriteCommit.promise;
          }
          return base.commitDocumentMutation(...args);
        },
        async loadDocument(...args) {
          if (intercepting && pausePoint === "before-load-document") {
            intercepting = false;
            entered.resolve();
            await release.promise;
          }
          return base.loadDocument(...args);
        },
        async loadDocumentWithHistoryRestoreState(...args) {
          if (
            intercepting &&
            (pausePoint === "during-history-load" ||
              pausePoint === "write-paused-before-commit")
          ) {
            intercepting = false;
            entered.resolve();
            await release.promise;
          }
          const result = await base.loadDocumentWithHistoryRestoreState(
            ...args,
          );
          if (intercepting && pausePoint === "after-history-load") {
            intercepting = false;
            // Start the edit immediately after the superseded read resolves.
            // Without in-lock install, the SQL lock releases before the
            // replacement installs, letting the edit commit and finish in that
            // turn before the stale reload overwrites it (Form 1).
            queueMicrotask(() => {
              if (!stateRef) return;
              afterHistoryEdit = setDocumentText(
                stateRef,
                noopSchedule,
                "survives key ab",
              );
            });
          }
          return result;
        },
      }),
    });
    stateRef = env.state;

    try {
      intercepting = true;
      const finalized = env.finalize();
      let edit: Promise<void> = Promise.resolve();
      if (pausePoint !== "after-history-load") {
        await entered.promise;
        if (pausePoint === "write-paused-before-commit") {
          holdWriteCommit = true;
        }
        // Form 2: start the edit while the reload holds the SQL lock so the
        // edit mutates initialDoc and is still saving when reload installs.
        edit = setDocumentText(env.state, noopSchedule, "survives key ab");
        expect(
          await flushMicrotasksUntil(
            () =>
              getTextValue(env.initialDoc) === "survives key ab" &&
              env.state.unsavedLocalEdits,
          ),
        ).toBe(true);
        expect(env.state.snapshot.text).toBe("survives key ab");
        release.resolve();
        if (pausePoint === "write-paused-before-commit") {
          await finalized;
          // Reload installed while the edit had not yet committed on main;
          // release the write so it completes or re-applies cleanly.
          releaseWriteCommit.resolve();
        }
      }
      await finalized;
      await edit;
      if (afterHistoryEdit) await afterHistoryEdit;

      expect(env.state.doc).not.toBe(env.initialDoc);
      if (!env.state.doc) throw new Error("Expected replacement live document");
      expect(getTextValue(env.state.doc)).toBe("survives key ab");
      expect(env.state.snapshot.text).toBe("survives key ab");
      expect(env.state.pendingLocalWrites).toBe(0);
      expect(env.state.unsavedLocalEdits).toBe(false);
      expect(
        (await sqlDocumentsPersistence.loadDocument(env.execSql, env.localId))
          ?.text,
      ).toBe("survives key ab");

      const reopened = await env.reopen();
      if (!reopened.doc) throw new Error("Expected reopened document");
      expect(getTextValue(reopened.doc)).toBe("survives key ab");
      expect(reopened.snapshot.text).toBe("survives key ab");
    } finally {
      release.resolve();
      releaseWriteCommit.resolve();
      env.close();
    }
  });
}

test("superseded reload coalesces an in-flight text write superseded by a newer keystroke", async () => {
  let holdHistory = false;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const env = await openSupersededReloadFixture({
    name: "superseded-reload-coalesce",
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
    holdHistory = true;
    const finalized = env.finalize();
    await entered.promise;

    const first = setDocumentText(env.state, noopSchedule, "survives key ab");
    expect(await flushMicrotasksUntil(() => env.state.unsavedLocalEdits)).toBe(
      true,
    );
    const second = setDocumentText(env.state, noopSchedule, "survives key abc");
    expect(env.state.snapshot.text).toBe("survives key abc");
    release.resolve();

    await Promise.all([finalized, first, second]);
    if (!env.state.doc) throw new Error("Expected replacement live document");
    expect(getTextValue(env.state.doc)).toBe("survives key abc");
    expect(env.state.snapshot.text).toBe("survives key abc");
    expect(env.state.pendingLocalWrites).toBe(0);

    const reopened = await env.reopen();
    expect(reopened.snapshot.text).toBe("survives key abc");
  } finally {
    release.resolve();
    env.close();
  }
});

test("superseded reload after an edit commits does not duplicate rows or lose attachment state", async () => {
  let holdNextCommit = false;
  let commitReached = Promise.withResolvers<void>();
  let releaseCommit = Promise.withResolvers<void>();

  const env = await openSupersededReloadFixture({
    blobStore: createMemoryBlobStore(),
    name: "superseded-reload-post-commit",
    wrapPersistence: (base) => ({
      ...base,
      async commitDocumentMutation(...args) {
        const result = await base.commitDocumentMutation(...args);
        if (holdNextCommit) {
          holdNextCommit = false;
          commitReached.resolve();
          await releaseCommit.promise;
        }
        return result;
      },
    }),
  });

  try {
    holdNextCommit = true;
    const addedRow = addRowToDocumentStore(env.state, noopSchedule, {
      title: "keep once",
    });
    await commitReached.promise;

    // Queue the losing finalize behind the committed row write on SQLite.
    const finalized = env.finalize();
    await flushMicrotasksUntil(() => env.state.doc === env.initialDoc);
    env.syncRequests.count = 0;
    releaseCommit.resolve();

    const [rowId] = await Promise.all([addedRow, finalized]);
    if (!rowId) throw new Error("Expected added row id");
    expect(env.state.doc).not.toBe(env.initialDoc);
    expect(env.state.snapshot.rows).toHaveLength(1);
    expect(env.state.snapshot.rows[0]?.id).toBe(rowId);
    expect(env.state.snapshot.rows[0]?.fields).toEqual({ title: "keep once" });
    expect(env.syncRequests.count).toBeGreaterThan(0);

    const reopened = await env.reopen();
    expect(reopened.snapshot.rows).toHaveLength(1);
    expect(reopened.snapshot.rows[0]?.id).toBe(rowId);

    // Also verify a committed attachment install survives an immediate reload.
    commitReached = Promise.withResolvers<void>();
    releaseCommit = Promise.withResolvers<void>();
    holdNextCommit = true;
    const attached = attachFilesToDocumentStore(env.state, noopSchedule, [
      {
        bytes: new Uint8Array([9, 8, 7]),
        mimeType: "application/octet-stream",
        name: "committed.bin",
      },
    ]);
    await commitReached.promise;
    const liveDoc = env.state.doc;
    if (!liveDoc) throw new Error("Expected live doc");
    const gen = captureDocumentStoreSyncGeneration(env.state, liveDoc);
    if (!gen) throw new Error("Expected live generation");
    const reload = reloadDocumentFromDurableHistory({
      expectedGeneration: gen,
      preserveQueuedWritesWhenIdentityMatches: true,
      state: env.state,
    });
    releaseCommit.resolve();
    await Promise.all([attached, reload]);
    expect(env.state.doc).not.toBe(liveDoc);
    expect(env.state.pendingAttachments).toHaveLength(1);
    expect(env.state.pendingAttachments[0]?.name).toBe("committed.bin");
  } finally {
    releaseCommit.resolve();
    env.close();
  }
});

test("post-commit reload lifts deferInitialUpdate and respects deferRemoteSync", async () => {
  let holdNextCommit = false;
  let commitReached = Promise.withResolvers<void>();
  let releaseCommit = Promise.withResolvers<void>();

  const env = await openSupersededReloadFixture({
    name: "superseded-reload-defer-flags",
    wrapPersistence: (base) => ({
      ...base,
      async commitDocumentMutation(...args) {
        const result = await base.commitDocumentMutation(...args);
        if (holdNextCommit) {
          holdNextCommit = false;
          commitReached.resolve();
          await releaseCommit.promise;
        }
        return result;
      },
    }),
  });

  try {
    // 1. A committed write followed by a same-identity reload lifts deferInitialUpdate.
    env.state.deferInitialUpdate = true;
    holdNextCommit = true;
    const textWrite = setDocumentText(
      env.state,
      noopSchedule,
      "lifts deferInitialUpdate",
    );
    await commitReached.promise;
    const finalized = env.finalize();
    await flushMicrotasksUntil(() => env.state.doc === env.initialDoc);
    env.syncRequests.count = 0;
    releaseCommit.resolve();
    await Promise.all([textWrite, finalized]);
    expect(env.state.doc).not.toBe(env.initialDoc);
    expect(env.state.deferInitialUpdate).toBe(false);
    expect(env.syncRequests.count).toBeGreaterThan(0);

    // 2. A committed deferRemoteSync write followed by a same-identity reload
    // skips requesting remote sync and does not clear unsaved edits on the new doc.
    commitReached = Promise.withResolvers<void>();
    releaseCommit = Promise.withResolvers<void>();
    holdNextCommit = true;
    const docBeforeDeferred = env.state.doc;
    if (!docBeforeDeferred) throw new Error("Expected live doc");
    const gen = captureDocumentStoreSyncGeneration(
      env.state,
      docBeforeDeferred,
    );
    if (!gen) throw new Error("Expected live generation");
    const deferredWrite = setDocumentStructuredFields(
      env.state,
      noopSchedule,
      "contact",
      { firstName: "Deferred" },
      { deferRemoteSync: true },
    );
    await commitReached.promise;
    env.syncRequests.count = 0;
    const reload = reloadDocumentFromDurableHistory({
      expectedGeneration: gen,
      preserveQueuedWritesWhenIdentityMatches: true,
      state: env.state,
    }).then((reloaded) => {
      // Simulate a fresh unsaved edit on the replacement doc before the old
      // deferred write's post-persist tail executes.
      env.state.unsavedLocalEdits = true;
      return reloaded;
    });
    releaseCommit.resolve();
    const [, reloaded] = await Promise.all([deferredWrite, reload]);
    expect(reloaded).toBe(true);
    expect(env.state.doc).not.toBe(docBeforeDeferred);
    expect(env.syncRequests.count).toBe(0);
    expect(env.state.unsavedLocalEdits).toBe(true);
    expect(env.state.snapshot.structuredFields).toMatchObject({
      firstName: "Deferred",
    });
  } finally {
    releaseCommit.resolve();
    env.close();
  }
});

for (const kind of ["fields", "row", "icon", "restore"] as const) {
  test(`superseded reload re-applies in-flight ${kind} write`, async () => {
    let holdHistory = false;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const env = await openSupersededReloadFixture({
      name: `superseded-reload-${kind}`,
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
      holdHistory = true;
      const finalized = env.finalize();
      await entered.promise;

      if (kind === "fields") {
        const write = setDocumentStructuredFields(
          env.state,
          noopSchedule,
          "contact",
          { firstName: "Ada" },
        );
        expect(
          await flushMicrotasksUntil(() => env.state.unsavedLocalEdits),
        ).toBe(true);
        release.resolve();
        await Promise.all([finalized, write]);
        expect(env.state.snapshot.structuredFields).toMatchObject({
          firstName: "Ada",
        });
        expect((await env.reopen()).snapshot.structuredFields).toMatchObject({
          firstName: "Ada",
        });
      } else if (kind === "row") {
        const write = addRowToDocumentStore(env.state, noopSchedule, {
          label: "item-1",
        });
        expect(
          await flushMicrotasksUntil(() => env.state.unsavedLocalEdits),
        ).toBe(true);
        release.resolve();
        const [, rowId] = await Promise.all([finalized, write]);
        if (!rowId) throw new Error("Expected added row id");
        expect(env.state.snapshot.rows).toHaveLength(1);
        expect(env.state.snapshot.rows[0]?.id).toBe(rowId);
        expect((await env.reopen()).snapshot.rows).toHaveLength(1);
      } else if (kind === "icon") {
        const write = setDocumentStoreIcon(
          env.state,
          noopSchedule,
          "phosphor:rocket-launch",
        );
        expect(
          await flushMicrotasksUntil(() => env.state.unsavedLocalEdits),
        ).toBe(true);
        release.resolve();
        const [, saved] = await Promise.all([finalized, write]);
        expect(saved).toBe(true);
        expect(env.state.snapshot.icon).toBe("phosphor:rocket-launch");
        expect((await env.reopen()).snapshot.icon).toBe(
          "phosphor:rocket-launch",
        );
      } else {
        const write = restoreDocumentStoreContent(env.state, noopSchedule, {
          rows: [],
          structuredFields: {},
          text: "restored text",
        });
        expect(
          await flushMicrotasksUntil(() => env.state.unsavedLocalEdits),
        ).toBe(true);
        release.resolve();
        const [, restored] = await Promise.all([finalized, write]);
        expect(restored).toBe(true);
        if (!env.state.doc) throw new Error("Expected live document");
        expect(getTextValue(env.state.doc)).toBe("restored text");
        expect(env.state.snapshot.text).toBe("restored text");
        expect((await env.reopen()).snapshot.text).toBe("restored text");
      }
    } finally {
      release.resolve();
      env.close();
    }
  });
}
