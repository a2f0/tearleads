import { describe, expect, test } from "bun:test";
import type { EngineDocumentSessionSnapshot } from "@tearleads/core/engine-wasm";
import {
  isNativeLibraryAvailable,
  openNativeMemoryEngine,
} from "@tearleads/core/native";
import type { CoLocatedRustEngineCoordinator } from "../sqlite/engine-worker/coLocatedRustCoordinatorTypes";
import { isCoLocatedRustEngineRequest } from "../sqlite/engine-worker/coLocatedRustEngineProtocol";
import { dirtySlicesForRustCommand } from "../sqlite/engine-worker/coLocatedRustPushHub";
import { ENGINE_READ_ONLY_METHODS } from "./engineReadOnlyMethods";
import {
  createDirectEngineTransport,
  createEngineClient,
  createRemoteEngineTransport,
  createWorkerEngineTransport,
  type EngineClient,
} from "./index";

const SAMPLE_AUTHOR = {
  organizationId: "org-sess-1",
  signerDeviceId: "dev-sess-1",
  signerPublicKeyBase64: Buffer.from(new Uint8Array(2592).fill(3)).toString(
    "base64",
  ),
  signerSecretKeyBase64: Buffer.from(new Uint8Array(4896).fill(4)).toString(
    "base64",
  ),
  signerUserId: "user-sess-1",
};

function stubSnapshot(
  overrides: Partial<EngineDocumentSessionSnapshot> = {},
): EngineDocumentSessionSnapshot {
  return {
    attachments: [],
    calendarChanged: false,
    canWrite: true,
    contactChanged: false,
    containerId: "ctr-1",
    created: false,
    deferInitialUpdate: false,
    documentId: null,
    documentKind: "note",
    effectiveAccessLevel: "admin",
    fieldValidationIssues: [],
    hasPendingLocalWrites: false,
    icon: null,
    localId: "doc-1",
    pendingBaseVersion: "",
    persisted: true,
    queuedUpdateId: null,
    relinkedElsewhere: false,
    rows: [],
    seedTag: null,
    structuredFields: {},
    text: "",
    title: "Untitled",
    unsavedLocalEdits: false,
    versionVector: "",
    writeAccess: "writable",
    ...overrides,
  };
}

async function exerciseSessionAndCredentialsRoundtrip(
  client: EngineClient,
): Promise<void> {
  await client.dispatch({ method: "migrateSchema" });
  await client.dispatch({
    method: "upsertContainer",
    params: {
      displayName: "Sessions",
      effectiveAccessLevel: "admin",
      id: "ctr-sess-1",
      organizationId: "org-sess-1",
    },
  });

  const opened = await client.dispatch({
    method: "openDocumentSession",
    params: {
      containerId: "ctr-sess-1",
      createIfMissing: true,
      documentKind: "note",
      initialSeedTag: "sdk-seed-1",
      initialText: "Hello session",
      localId: "doc-sess-1",
      organizationId: "org-sess-1",
      userId: "user-sess-1",
    },
  });
  expect(opened.kind).toBe("documentSessionSnapshot");
  if (opened.kind !== "documentSessionSnapshot") return;
  expect(opened.snapshot.created).toBe(true);
  expect(opened.snapshot.text).toBe("Hello session");

  const staged = await client.dispatch({
    method: "applyDocumentSessionEdit",
    params: {
      commitMode: "stageOnly",
      edit: { kind: "setText", text: "Staged session text" },
      localId: "doc-sess-1",
    },
  });
  expect(staged.kind).toBe("documentSessionSnapshot");
  if (staged.kind !== "documentSessionSnapshot") return;
  expect(staged.snapshot.unsavedLocalEdits).toBe(true);
  expect(staged.snapshot.persisted).toBe(false);

  const flushed = await client.dispatch({
    method: "applyDocumentSessionEdit",
    params: { action: "flush", localId: "doc-sess-1" },
  });
  expect(flushed.kind).toBe("documentSessionSnapshot");
  if (flushed.kind !== "documentSessionSnapshot") return;
  expect(flushed.snapshot.unsavedLocalEdits).toBe(false);
  expect(flushed.snapshot.persisted).toBe(true);
  expect(flushed.snapshot.text).toBe("Staged session text");

  const history = await client.dispatch({
    method: "inspectDocumentHistory",
    params: {
      includeDiff: true,
      includeFoundingUpdate: true,
      localId: "doc-sess-1",
      stopIndex: 0,
    },
  });
  expect(history.kind).toBe("documentHistoryInspected");
  if (history.kind !== "documentHistoryInspected") return;
  expect(history.result.stopCount).toBeGreaterThanOrEqual(1);
  expect(history.result.foundingUpdate?.seedTag).toBe("sdk-seed-1");
  expect(history.result.view?.text.length).toBeGreaterThan(0);

  // Session edits defer FTS5 until closeDocumentSession flushes it.
  const readOnly = {
    batchLimit: 10,
    method: "runIndexBackfillBatch",
    readOnly: true,
  } as const;
  expect(await client.dispatch(readOnly)).toMatchObject({
    kind: "indexBackfillBatch",
    result: { done: false, remainingDocuments: 1 },
  });
  expect(
    await client.dispatch({
      localId: "doc-sess-1",
      method: "closeDocumentSession",
    }),
  ).toEqual({
    kind: "documentSessionClosed",
    result: {
      closed: true,
      discardedUnsavedEdits: false,
      localId: "doc-sess-1",
    },
  });
  expect(await client.dispatch(readOnly)).toMatchObject({
    kind: "indexBackfillBatch",
    result: { done: true },
  });

  const started = await client.dispatch({
    config: {
      apiOrigin: "https://api.example",
      deviceId: "dev-sess-1",
      userId: "user-sess-1",
    },
    initialCrawl: false,
    method: "syncStart",
    session: {
      issuedAtMs: Date.now(),
      token: "tok-sess-1",
      userId: "user-sess-1",
    },
  });
  expect(started.kind).toBe("syncStatus");
  if (started.kind !== "syncStatus") return;
  expect(started.status.credentialsInstalled).toBe(false);

  const installed = await client.dispatch({
    credentials: { author: SAMPLE_AUTHOR },
    method: "syncInstallCredentials",
  });
  expect(installed.kind).toBe("syncStatus");
  if (installed.kind !== "syncStatus") return;
  expect(installed.status.credentialsInstalled).toBe(true);
}

describe("EngineClient session, history, backfill, syncInstallCredentials, and deleteDatabase", () => {
  test("classifies read-only vs mutating session, backfill, and credential methods", () => {
    expect(ENGINE_READ_ONLY_METHODS.has("closeDocumentSession")).toBe(true);
    expect(ENGINE_READ_ONLY_METHODS.has("inspectDocumentHistory")).toBe(true);
    expect(ENGINE_READ_ONLY_METHODS.has("openDocumentSession")).toBe(false);
    expect(ENGINE_READ_ONLY_METHODS.has("applyDocumentSessionEdit")).toBe(
      false,
    );
    expect(ENGINE_READ_ONLY_METHODS.has("runIndexBackfillBatch")).toBe(false);
    expect(ENGINE_READ_ONLY_METHODS.has("syncInstallCredentials")).toBe(false);
  });

  test("validates worker protocol requests and rejects malformed session or credential payloads", () => {
    const valid: unknown[] = [
      {
        id: 1,
        method: "openDocumentSession",
        params: {
          containerId: null,
          createIfMissing: true,
          initialFields: { title: "Draft" },
          initialText: "",
          localId: "doc-1",
        },
      },
      {
        id: 2,
        method: "applyDocumentSessionEdit",
        params: {
          commitMode: "stageOnly",
          edit: { kind: "setText", text: "hi" },
          localId: "doc-1",
        },
      },
      {
        id: 3,
        method: "applyDocumentSessionEdit",
        params: { action: "flush", localId: "doc-1" },
      },
      {
        discardUnsaved: true,
        id: 4,
        localId: "doc-1",
        method: "closeDocumentSession",
      },
      {
        id: 5,
        method: "inspectDocumentHistory",
        params: {
          attributionSegments: [{ peerId: "1" }],
          includeBlame: true,
          localId: "doc-1",
          stopIndex: -1,
        },
      },
      {
        afterDocumentLocalId: "doc-1",
        batchLimit: 25,
        id: 6,
        method: "runIndexBackfillBatch",
        readOnly: false,
      },
      {
        credentials: { author: SAMPLE_AUTHOR, callerKeys: {} },
        id: 7,
        method: "syncInstallCredentials",
      },
    ];
    for (const sample of valid) {
      expect(isCoLocatedRustEngineRequest(sample)).toBe(true);
    }

    const invalid: unknown[] = [
      {
        id: 1,
        method: "openDocumentSession",
        params: { localId: "doc-1", runtimePeerSeed: "injected" },
      },
      {
        id: 2,
        method: "applyDocumentSessionEdit",
        params: {
          action: "flush",
          edit: { kind: "setText", text: "both" },
          localId: "doc-1",
        },
      },
      {
        id: 3,
        method: "applyDocumentSessionEdit",
        params: {
          commitMode: "bogus",
          edit: { kind: "setText", text: "x" },
          localId: "doc-1",
        },
      },
      {
        id: 4,
        method: "applyDocumentSessionEdit",
        params: { edit: { kind: "bogus" }, localId: "doc-1" },
      },
      { id: 5, localId: "", method: "closeDocumentSession" },
      {
        id: 6,
        method: "inspectDocumentHistory",
        params: { localId: "doc-1", stopIndex: -2 },
      },
      { batchLimit: 0, id: 7, method: "runIndexBackfillBatch" },
      {
        credentials: { author: SAMPLE_AUTHOR, runtimePeerSeed: "injected" },
        id: 8,
        method: "syncInstallCredentials",
      },
      {
        credentials: { author: { organizationId: "org-1" } },
        id: 9,
        method: "syncInstallCredentials",
      },
      {
        credentials: { author: SAMPLE_AUTHOR, peerId: 1 },
        id: 10,
        method: "syncInstallCredentials",
      },
      {
        credentials: { author: SAMPLE_AUTHOR, peerId: 0 },
        id: 11,
        method: "syncInstallCredentials",
      },
    ];
    for (const sample of invalid) {
      expect(isCoLocatedRustEngineRequest(sample)).toBe(false);
    }
  });

  test("maps dirty slices in coLocatedRustPushHub for sessions, backfill, and credentials", () => {
    expect(
      dirtySlicesForRustCommand(
        { method: "openDocumentSession", params: { localId: "d-1" } },
        {
          kind: "documentSessionSnapshot",
          snapshot: stubSnapshot({ created: false }),
        },
      ),
    ).toEqual([]);
    expect(
      dirtySlicesForRustCommand(
        { method: "openDocumentSession", params: { localId: "d-1" } },
        {
          kind: "documentSessionSnapshot",
          snapshot: stubSnapshot({ created: true }),
        },
      ),
    ).toContain("explorer");
    expect(
      dirtySlicesForRustCommand(
        {
          method: "applyDocumentSessionEdit",
          params: {
            commitMode: "stageOnly",
            edit: { kind: "setText", text: "draft" },
            localId: "d-1",
          },
        },
        {
          kind: "documentSessionSnapshot",
          snapshot: stubSnapshot({ persisted: false }),
        },
      ),
    ).toEqual(["document-session"]);
    expect(
      dirtySlicesForRustCommand(
        {
          method: "applyDocumentSessionEdit",
          params: { action: "flush", localId: "d-1" },
        },
        {
          kind: "documentSessionSnapshot",
          snapshot: stubSnapshot({ contactChanged: true, persisted: true }),
        },
      ),
    ).toContain("contacts");
    expect(
      dirtySlicesForRustCommand(
        { method: "runIndexBackfillBatch" },
        {
          kind: "indexBackfillBatch",
          result: {
            done: true,
            failedDocuments: 0,
            nextDocumentCursor: null,
            processedContainers: 0,
            processedDocuments: 0,
            prunedContainerOrphans: 0,
            prunedDocumentOrphans: 0,
            remainingContainers: 0,
            remainingDocuments: 0,
          },
        },
      ),
    ).toEqual([]);
    expect(
      dirtySlicesForRustCommand(
        { method: "runIndexBackfillBatch" },
        {
          kind: "indexBackfillBatch",
          result: {
            done: true,
            failedDocuments: 0,
            nextDocumentCursor: null,
            processedContainers: 0,
            processedDocuments: 2,
            prunedContainerOrphans: 0,
            prunedDocumentOrphans: 0,
            remainingContainers: 0,
            remainingDocuments: 0,
          },
        },
      ),
    ).toEqual(["explorer", "calendar", "system-monitor"]);
    expect(
      dirtySlicesForRustCommand({
        credentials: { author: SAMPLE_AUTHOR },
        method: "syncInstallCredentials",
      }),
    ).toEqual(["runtime", "sync-queues", "system-monitor"]);
  });

  test("wires optional deleteDatabase across workerEngineTransport and EngineClient", async () => {
    let deleteCalls = 0;
    let shouldReject = true;
    let closedCoordinator = false;
    const coordinator: CoLocatedRustEngineCoordinator = {
      close: async () => {
        closedCoordinator = true;
      },
      deleteDatabase: async () => {
        deleteCalls += 1;
        if (shouldReject) {
          throw new Error("not leader");
        }
      },
      execute: async () => ({ kind: "closed" }),
      getState: () => ({ epoch: 1, status: "idle" }),
      retry: () => {},
      start: () => {},
      subscribePushEvents: () => () => {},
      tabId: "tab-test",
    };

    const client = createEngineClient(
      createWorkerEngineTransport(coordinator, {
        closeCoordinatorOnClose: true,
      }),
    );
    expect(typeof client.deleteDatabase).toBe("function");
    await expect(client.deleteDatabase?.()).rejects.toThrow(/not leader/);
    expect(closedCoordinator).toBe(false);

    shouldReject = false;
    await client.deleteDatabase?.();
    expect(deleteCalls).toBe(2);
    expect(closedCoordinator).toBe(true);
    await expect(client.deleteDatabase?.()).rejects.toThrow(
      /EngineClient is closed/,
    );
  });

  test.if(isNativeLibraryAvailable())(
    "executes session, history, backfill, credentials, and deleteDatabase over direct and remote transports",
    async () => {
      const directEngine = openNativeMemoryEngine();
      let directDeleted = false;
      const directWithoutDelete = createDirectEngineTransport(directEngine);
      expect(directWithoutDelete.deleteDatabase).toBeUndefined();
      expect(
        createEngineClient(directWithoutDelete).deleteDatabase,
      ).toBeUndefined();

      const directClient = createEngineClient(
        createDirectEngineTransport(directEngine, {
          closeHostOnClose: true,
          deleteDatabase: () => {
            directDeleted = true;
          },
        }),
      );
      await exerciseSessionAndCredentialsRoundtrip(directClient);
      await directClient.deleteDatabase?.();
      expect(directDeleted).toBe(true);

      const remoteEngine = openNativeMemoryEngine();
      let remoteDeleted = false;
      const remoteClient = createEngineClient(
        createRemoteEngineTransport(
          {
            callRawProto: async (req) => remoteEngine.callRawProto(req),
            close: () => remoteEngine.close(),
          },
          {
            deleteDatabase: () => {
              remoteDeleted = true;
            },
          },
        ),
      );
      await exerciseSessionAndCredentialsRoundtrip(remoteClient);
      await remoteClient.deleteDatabase?.();
      expect(remoteDeleted).toBe(true);
    },
  );
});
