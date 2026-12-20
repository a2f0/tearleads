import { describe, expect, test } from "bun:test";
import type {
  DocumentsRuntime,
  EngineClient,
  EngineClientCommand,
  EngineClientCommandResult,
} from "@tearleads/client-sdk";
import {
  type EngineDocumentSessionEvent,
  getOrCreateEngineDocumentStore,
  INITIAL_ENGINE_DOCUMENT_SESSION_STATE,
  transitionEngineDocumentSession,
} from "@tearleads/client-sdk/engine-workflows";
import type { EngineDocumentSessionSnapshot } from "@tearleads/core/engine-wasm";

function makeSessionSnapshot(localId: string): EngineDocumentSessionSnapshot {
  return {
    attachments: [],
    calendarChanged: false,
    canWrite: true,
    contactChanged: false,
    containerId: "c-1",
    created: false,
    deferInitialUpdate: false,
    documentId: null,
    documentKind: "note",
    effectiveAccessLevel: "admin",
    fieldValidationIssues: [],
    hasPendingLocalWrites: false,
    icon: null,
    localId,
    pendingBaseVersion: "{}",
    queuedUpdateId: null,
    relinkedElsewhere: false,
    rows: [],
    seedTag: null,
    structuredFields: {},
    text: "hello",
    title: "hello",
    unsavedLocalEdits: false,
    versionVector: "{}",
    writeAccess: "writable",
  };
}

function makeReadyRuntime(): DocumentsRuntime {
  return {
    auth: {
      isAuthenticated: false,
      organizationId: "org-1",
      rootContainerId: "c-1",
      userId: "user-1",
    },
    crypto: {
      encapsulationKeyPair: null,
      signingFingerprint: "fp-1",
      signingKeyPair: null,
      userEncryptionSecretKeys: [],
    },
    infra: { blobStore: null, dbStatus: "ready", execSql: async () => [] },
    state: { containerId: "c-1", domainScope: "scope-1", online: false },
    util: { log: () => undefined, logError: () => undefined },
  } as unknown as DocumentsRuntime;
}

function runEvents(events: ReadonlyArray<EngineDocumentSessionEvent>) {
  let current = {
    effect: { kind: "none" } as ReturnType<
      typeof transitionEngineDocumentSession
    >["effect"],
    state: INITIAL_ENGINE_DOCUMENT_SESSION_STATE,
  };
  for (const ev of events) {
    current = transitionEngineDocumentSession(current.state, ev);
  }
  return current;
}

function createStubSessionClient(
  onDispatch: (
    command: EngineClientCommand,
  ) => Promise<EngineClientCommandResult>,
) {
  const dispatched: string[] = [];
  const client = {
    dispatch(command: EngineClientCommand) {
      if (command.method === "syncStatus") {
        return Promise.resolve({
          kind: "syncStatus",
          status: {
            authenticated: false,
            credentialsInstalled: false,
            effects: [],
            lastWorkflowResult: null,
            lifecycle: "logged_out",
            pendingAttachmentSyncs: [],
            pendingDocumentSyncs: [],
            pendingHttpRequestId: null,
            primaryAttention: null,
            realtimeState: "disconnected",
            treeReady: false,
          },
        } satisfies EngineClientCommandResult);
      }
      dispatched.push(command.method);
      return onDispatch(command);
    },
    getSnapshot: () => ({ status: "loading" }),
    onSyncStatus: () => () => undefined,
    subscribe: () => () => undefined,
  } as unknown as EngineClient;
  return { client, dispatched };
}

function closedResult(localId: string): EngineClientCommandResult {
  return {
    kind: "documentSessionClosed",
    result: { closed: true, discardedUnsavedEdits: false, localId },
  };
}

describe("transitionEngineDocumentSession", () => {
  test("quick remount while closing defers reopen until close settles", () => {
    const closingWithReopen = runEvents([
      { requestId: 1, type: "open-requested" },
      { nextRequestId: 2, requestId: 1, type: "open-succeeded" },
      { requestId: 3, type: "close-requested" },
      { requestId: 4, type: "open-requested" },
    ]);
    expect(closingWithReopen.effect).toEqual({ kind: "none" });
    expect(closingWithReopen.state).toEqual({
      mode: "release",
      reopenWhenDone: true,
      requestId: 3,
      status: "closing",
    });

    const reopened = transitionEngineDocumentSession(closingWithReopen.state, {
      nextRequestId: 5,
      requestId: 3,
      type: "close-settled",
    });
    expect(reopened.effect).toEqual({ kind: "dispatch-open", requestId: 5 });
    expect(reopened.state).toEqual({
      closeWhenDone: "none",
      reopenAfterExclusive: false,
      reopening: true,
      requestId: 5,
      status: "opening",
    });

    // Deleted before it was opened again, it is not made a second time.
    const deleted = transitionEngineDocumentSession(reopened.state, {
      cause: "missing",
      requestId: 5,
      type: "open-failed",
    });
    expect(deleted.state).toEqual({ status: "gone" });
  });

  test("unmount while opening immediately closes once open settles (zero session leak)", () => {
    const settled = runEvents([
      { requestId: 1, type: "open-requested" },
      { requestId: 2, type: "close-requested" },
      { nextRequestId: 3, requestId: 1, type: "open-succeeded" },
    ]);
    expect(settled.effect).toEqual({ kind: "dispatch-close", requestId: 3 });
    expect(settled.state).toEqual({
      mode: "release",
      reopenWhenDone: false,
      requestId: 3,
      status: "closing",
    });

    const idle = transitionEngineDocumentSession(settled.state, {
      nextRequestId: 4,
      requestId: 3,
      type: "close-settled",
    });
    expect(idle.state).toEqual({ status: "idle" });
  });

  test("unmount + remount while opening cancels pending close and ignores stale tags", () => {
    const keptOpen = runEvents([
      { requestId: 1, type: "open-requested" },
      { requestId: 2, type: "close-requested" },
      { requestId: 3, type: "open-requested" },
      { nextRequestId: 4, requestId: 99, type: "open-succeeded" },
      { nextRequestId: 5, requestId: 1, type: "open-succeeded" },
    ]);
    expect(keptOpen.effect).toEqual({ kind: "none" });
    expect(keptOpen.state).toEqual({ sessionId: 1, status: "open" });
  });

  test("exclusive close suspends concurrent open requests until exclusive-released", () => {
    const suspended = runEvents([
      { requestId: 1, type: "open-requested" },
      { nextRequestId: 2, requestId: 1, type: "open-succeeded" },
      { requestId: 3, type: "exclusive-close-requested" },
      { requestId: 4, type: "open-requested" },
      { nextRequestId: 5, requestId: 3, type: "close-settled" },
    ]);
    expect(suspended.effect).toEqual({ kind: "none" });
    expect(suspended.state).toEqual({
      reopening: true,
      resumeWhenReleased: true,
      status: "suspended",
    });

    const resumed = transitionEngineDocumentSession(suspended.state, {
      requestId: 6,
      retainHeld: true,
      type: "exclusive-released",
    });
    expect(resumed.effect).toEqual({ kind: "dispatch-open", requestId: 6 });
    expect(resumed.state).toEqual({
      closeWhenDone: "none",
      reopenAfterExclusive: false,
      reopening: true,
      requestId: 6,
      status: "opening",
    });
  });
});

describe("transitionEngineDocumentSession when an engine is replaced", () => {
  const open = { sessionId: 1, status: "open" } as const;
  const reopening = transitionEngineDocumentSession(open, {
    requestId: 2,
    type: "engine-restarted",
  });

  test("an open document is opened again, and its session is the new one", () => {
    expect(reopening.effect).toEqual({ kind: "dispatch-open", requestId: 2 });
    expect(
      transitionEngineDocumentSession(reopening.state, {
        nextRequestId: 3,
        requestId: 2,
        type: "open-succeeded",
      }).state,
    ).toEqual({ sessionId: 2, status: "open" });
  });

  test("only the session that is open now can be reported lost", () => {
    const lose = (sessionId: number) =>
      transitionEngineDocumentSession(
        { sessionId: 2, status: "open" },
        { requestId: 3, sessionId, type: "session-lost" },
      ).state.status;
    // An edit that was sent before the document was opened again.
    expect(lose(1)).toBe("open");
    expect(lose(2)).toBe("opening");
  });

  test("a document deleted meanwhile stays gone, whoever asks for it", () => {
    const gone = transitionEngineDocumentSession(reopening.state, {
      cause: "missing",
      requestId: 2,
      type: "open-failed",
    });
    expect(gone.state).toEqual({ status: "gone" });
    for (const type of ["open-requested", "engine-restarted"] as const) {
      expect(
        transitionEngineDocumentSession(gone.state, { requestId: 3, type }),
      ).toEqual({ effect: { kind: "none" }, state: gone.state });
    }
  });

  test("an attempt that failed does not let the document be created again", () => {
    const failed = transitionEngineDocumentSession(reopening.state, {
      cause: "engine-lost",
      requestId: 2,
      type: "open-failed",
    });
    expect(failed.state).toEqual({ reopening: true, status: "idle" });
    // Closed for good or for a while, it is still a document that was open.
    const suspended = transitionEngineDocumentSession(failed.state, {
      requestId: 3,
      type: "exclusive-close-requested",
    });
    for (const again of [
      transitionEngineDocumentSession(failed.state, {
        requestId: 4,
        type: "open-requested",
      }),
      transitionEngineDocumentSession(suspended.state, {
        requestId: 4,
        retainHeld: true,
        type: "exclusive-released",
      }),
    ]) {
      expect(again.state).toMatchObject({ reopening: true, status: "opening" });
    }
  });

  test.each([
    { after: { status: "idle" }, close: "close-requested" },
    {
      after: { resumeWhenReleased: false, status: "suspended" },
      close: "exclusive-close-requested",
    },
  ] as const)("an opening awaited for $close ends with its engine", (run) => {
    const closing = runEvents([
      { requestId: 1, type: "open-requested" },
      { requestId: 2, type: run.close },
      { requestId: 3, type: "engine-restarted" },
    ]);
    expect(closing.effect).toEqual({ kind: "none" });
    expect(closing.state).toEqual(run.after);
  });

  test("an opening that the old engine took is asked of the new one", () => {
    const { state } = transitionEngineDocumentSession(
      INITIAL_ENGINE_DOCUMENT_SESSION_STATE,
      { requestId: 1, type: "open-requested" },
    );
    const again = transitionEngineDocumentSession(state, {
      requestId: 2,
      type: "engine-restarted",
    });
    expect(again.effect).toEqual({ kind: "dispatch-open", requestId: 2 });
    // It was never open, so a missing document is no deleted one.
    expect(
      transitionEngineDocumentSession(again.state, {
        cause: "missing",
        requestId: 2,
        type: "open-failed",
      }).state,
    ).toEqual({ status: "idle" });
  });
});

describe("EngineDocumentStore session lifecycle races and cache eviction", () => {
  test("unmount during in-flight open closes Rust session and evicts idle store from cache", async () => {
    const pending: {
      resolveOpen: ((res: EngineClientCommandResult) => void) | null;
    } = { resolveOpen: null };
    const { client, dispatched } = createStubSessionClient((command) => {
      if (command.method === "openDocumentSession") {
        return new Promise((resolve) => {
          pending.resolveOpen = resolve;
        });
      }
      if (command.method === "closeDocumentSession") {
        return Promise.resolve(closedResult(command.localId));
      }
      throw new Error(`Unexpected ${command.method}`);
    });

    const runtime = makeReadyRuntime();
    const storeA = getOrCreateEngineDocumentStore(client, "doc-race", runtime);
    const release = storeA.retainSession();
    release();
    expect(dispatched).toEqual(["openDocumentSession"]);

    pending.resolveOpen?.({
      kind: "documentSessionSnapshot",
      snapshot: makeSessionSnapshot("doc-race"),
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(dispatched).toEqual(["openDocumentSession", "closeDocumentSession"]);

    expect(
      getOrCreateEngineDocumentStore(client, "doc-race", runtime),
    ).not.toBe(storeA);
  });

  test("quick remount while close is in flight reopens session for the new live holder", async () => {
    const pending: {
      resolveClose: ((res: EngineClientCommandResult) => void) | null;
    } = { resolveClose: null };
    const { client, dispatched } = createStubSessionClient((command) => {
      if (command.method === "openDocumentSession") {
        return Promise.resolve({
          kind: "documentSessionSnapshot",
          snapshot: makeSessionSnapshot("doc-remount"),
        });
      }
      if (command.method === "closeDocumentSession") {
        return new Promise((resolve) => {
          pending.resolveClose = resolve;
        });
      }
      throw new Error(`Unexpected ${command.method}`);
    });

    const store = getOrCreateEngineDocumentStore(
      client,
      "doc-remount",
      makeReadyRuntime(),
    );
    const release1 = store.retainSession();
    expect(await store.ensureInitialized()).toBe(true);
    release1();

    const release2 = store.retainSession();
    const reopenedPromise = store.ensureInitialized();
    pending.resolveClose?.(closedResult("doc-remount"));
    expect(await reopenedPromise).toBe(true);
    expect(dispatched).toEqual([
      "openDocumentSession",
      "closeDocumentSession",
      "openDocumentSession",
    ]);

    release2();
    pending.resolveClose?.(closedResult("doc-remount"));
    await new Promise((r) => setTimeout(r, 10));
  });

  test("restoreContent while a concurrent remount arrives during closing resolves without hanging or reopening before restore", async () => {
    const pending: {
      resolveClose: ((res: EngineClientCommandResult) => void) | null;
    } = { resolveClose: null };
    const { client, dispatched } = createStubSessionClient((command) => {
      if (command.method === "openDocumentSession") {
        return Promise.resolve({
          kind: "documentSessionSnapshot",
          snapshot: makeSessionSnapshot("doc-restore-race"),
        });
      }
      if (command.method === "closeDocumentSession") {
        return new Promise((resolve) => {
          pending.resolveClose = resolve;
        });
      }
      if (command.method === "restoreDocumentContent") {
        return Promise.resolve({
          kind: "documentContentRestored",
          result: {
            calendarChanged: false,
            changed: true,
            contactChanged: false,
            documentId: null,
            localId: "doc-restore-race",
            queuedUpdateId: null,
            versionVector: "{}",
          },
        });
      }
      throw new Error(`Unexpected ${command.method}`);
    });

    const store = getOrCreateEngineDocumentStore(
      client,
      "doc-restore-race",
      makeReadyRuntime(),
    );
    const release1 = store.retainSession();
    expect(await store.ensureInitialized()).toBe(true);

    const restorePromise = store.restoreContent({
      rows: [],
      structuredFields: {},
      text: "Restored cleanly",
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(dispatched).toEqual(["openDocumentSession", "closeDocumentSession"]);

    // Concurrent remount arrives while exclusive close is in flight!
    const release2 = store.retainSession();
    pending.resolveClose?.(closedResult("doc-restore-race"));

    expect(await restorePromise).toBe(true);
    // restoreDocumentContent MUST execute BEFORE the session reopens!
    expect(dispatched).toEqual([
      "openDocumentSession",
      "closeDocumentSession",
      "restoreDocumentContent",
      "openDocumentSession",
    ]);

    release1();
    release2();
    pending.resolveClose?.(closedResult("doc-restore-race"));
    await new Promise((r) => setTimeout(r, 10));
  });
});
