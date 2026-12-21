import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type CompletedDownloadItem,
  createDomainScope,
  createEngineClient,
  type EngineClient,
  type EngineTransport,
  type EngineTransportPushHandlers,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { openEngineClientForTest } from "../../../test/helpers/engineIntegrationHarness";
import * as UseIdentityEngineClient from "../engine/useIdentityEngineClient";
import {
  clearEngineDownloadHistory,
  getOrCreateEngineDownloadHistoryStore,
} from "./domainDownloadHistory";
import { useDomainDownloadHistory } from "./useDomainDownloadHistory";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  for (const spy of spies.splice(0)) spy.mockRestore();
});

interface TestEngineHistoryHarness {
  readonly clearCalls: number;
  readonly client: EngineClient;
  readonly emitRestart: () => void;
  readonly emitSyncQueuesInvalidation: () => void;
  readonly listCalls: number;
  setHistory: (items: ReadonlyArray<CompletedDownloadItem>) => void;
}

function createEngineHistoryHarness(
  initialItems: ReadonlyArray<CompletedDownloadItem> = [],
  options: {
    readonly deferList?: (() => Promise<void>) | undefined;
  } = {},
): TestEngineHistoryHarness {
  let items = [...initialItems];
  let revision = 1;
  let listCalls = 0;
  let clearCalls = 0;
  let pushHandlers: EngineTransportPushHandlers | null = null;

  const transport: EngineTransport = {
    async execute(command) {
      if (command.method === "listDownloadHistory") {
        listCalls += 1;
        const snapshot = [...items];
        if (options.deferList) await options.deferList();
        return { items: snapshot, kind: "downloadHistory" };
      }
      if (command.method === "clearDownloadHistory") {
        clearCalls += 1;
        const cleared = items.length > 0;
        items = [];
        if (cleared) {
          revision += 1;
          pushHandlers?.onInvalidateSlices?.(["sync-queues"]);
        }
        return { cleared, kind: "downloadHistoryCleared" };
      }
      if (
        command.method === "getSliceSnapshot" &&
        command.slice === "sync-queues"
      ) {
        return {
          kind: "sliceSnapshot",
          snapshot: {
            revision,
            slice: "sync-queues",
            state: {
              intents: [],
              notices: [],
              orphanedDocumentCount: 0,
              pendingDownloadCount: 0,
              recoveryFolderCount: 0,
              syncStatus: null,
            },
          },
        };
      }
      return { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      pushHandlers = handlers;
      return () => {
        pushHandlers = null;
      };
    },
  };

  return {
    get clearCalls() {
      return clearCalls;
    },
    client: createEngineClient(transport),
    emitRestart() {
      revision = 1;
      items = [];
      pushHandlers?.onEngineRestart?.();
    },
    emitSyncQueuesInvalidation() {
      revision += 1;
      pushHandlers?.onInvalidateSlices?.(["sync-queues"]);
    },
    get listCalls() {
      return listCalls;
    },
    setHistory(nextItems) {
      items = [...nextItems];
    },
  };
}

const DOC_ALPHA: CompletedDownloadItem = {
  containerId: "folder-1",
  documentId: "remote-alpha",
  localId: "alpha",
  objectKind: "document",
  title: "Alpha Notes",
};

const FOLDER_TRIPS: CompletedDownloadItem = {
  documentId: "remote-trips",
  localId: "trips",
  objectKind: "container",
  title: "Trips",
};

function mockIdentityClient(getClient: () => EngineClient | null): void {
  spies.push(
    spyOn(
      UseIdentityEngineClient,
      "useIdentityEngineClient",
    ).mockImplementation(getClient),
  );
}

test("useDomainDownloadHistory loads engine history, follows sync-queues updates, and resets on engine restart", async () => {
  const scope = createDomainScope();
  const harness = createEngineHistoryHarness([DOC_ALPHA]);
  mockIdentityClient(() => harness.client);

  const view = renderHook(() => useDomainDownloadHistory(scope));
  await waitFor(() =>
    expect(view.result.current.completed).toEqual([DOC_ALPHA]),
  );

  await act(async () => {
    harness.setHistory([FOLDER_TRIPS, DOC_ALPHA]);
    harness.emitSyncQueuesInvalidation();
  });
  await waitFor(() =>
    expect(view.result.current.completed).toEqual([FOLDER_TRIPS, DOC_ALPHA]),
  );

  // Worker restart resets in-memory download history even when the restarted
  // engine starts slice revisions back at 1.
  await act(async () => {
    harness.emitRestart();
  });
  await waitFor(() => expect(view.result.current.completed).toEqual([]));
  await harness.client.close();
});

test("useDomainDownloadHistory switches cleanly when the identity engine client is replaced", async () => {
  const scope = createDomainScope();
  const engineA = createEngineHistoryHarness([DOC_ALPHA]);
  const engineB = createEngineHistoryHarness([FOLDER_TRIPS]);
  let activeClient: EngineClient | null = engineA.client;
  mockIdentityClient(() => activeClient);

  const view = renderHook(() => useDomainDownloadHistory(scope));
  await waitFor(() =>
    expect(view.result.current.completed).toEqual([DOC_ALPHA]),
  );

  activeClient = engineB.client;
  view.rerender();
  await waitFor(() =>
    expect(view.result.current.completed).toEqual([FOLDER_TRIPS]),
  );

  activeClient = null;
  view.rerender();
  expect(view.result.current.completed).toEqual([]);

  await engineA.client.close();
  await engineB.client.close();
});

test("useDomainDownloadHistory reads nothing while disabled and refreshes on domainScope rotation", async () => {
  let scope = createDomainScope();
  let enabled = false;
  const harness = createEngineHistoryHarness([DOC_ALPHA]);
  mockIdentityClient(() => harness.client);

  const view = renderHook(() => useDomainDownloadHistory(scope, { enabled }));
  await act(async () => {
    await Promise.resolve();
  });
  expect(harness.listCalls).toBe(0);
  expect(view.result.current.completed).toEqual([]);

  enabled = true;
  view.rerender();
  await waitFor(() =>
    expect(view.result.current.completed).toEqual([DOC_ALPHA]),
  );

  // Rotating domainScope on the same engineClient re-reads history.
  harness.setHistory([FOLDER_TRIPS]);
  scope = createDomainScope();
  view.rerender();
  await waitFor(() =>
    expect(view.result.current.completed).toEqual([FOLDER_TRIPS]),
  );

  // Disabling hides cached entries immediately without dispatching a read.
  const callsBeforeDisable = harness.listCalls;
  enabled = false;
  view.rerender();
  expect(view.result.current.completed).toEqual([]);
  expect(harness.listCalls).toBe(callsBeforeDisable);

  await harness.client.close();
});

test("clearEngineDownloadHistory supersedes a late in-flight listDownloadHistory response", async () => {
  const scope = createDomainScope();
  let releaseFirstRead: (() => void) | null = null;
  let deferredOnce = false;
  const harness = createEngineHistoryHarness([DOC_ALPHA], {
    deferList: () => {
      if (deferredOnce) return Promise.resolve();
      deferredOnce = true;
      return new Promise<void>((resolve) => {
        releaseFirstRead = resolve;
      });
    },
  });
  mockIdentityClient(() => harness.client);

  const view = renderHook(() => useDomainDownloadHistory(scope));
  await waitFor(() => expect(releaseFirstRead).not.toBeNull());

  // Clear runs while the initial listDownloadHistory is still in flight.
  await act(async () => {
    clearEngineDownloadHistory(harness.client);
    await Promise.resolve();
  });
  await waitFor(() => expect(harness.clearCalls).toBe(1));

  // Releasing the stale pre-clear read must never resurrect Alpha.
  await act(async () => {
    releaseFirstRead?.();
    await Promise.resolve();
  });
  expect(view.result.current.completed).toEqual([]);

  await harness.client.close();
});

test("a throwing store subscriber does not block sibling listeners or wedge refreshes", async () => {
  const harness = createEngineHistoryHarness([DOC_ALPHA]);
  const store = getOrCreateEngineDownloadHistoryStore(harness.client);
  let siblingCalls = 0;
  const unsubThrowing = store.subscribe(() => {
    throw new Error("listener boom");
  });
  const unsubSibling = store.subscribe(() => {
    siblingCalls += 1;
  });

  await waitFor(() => expect(siblingCalls).toBe(1));
  expect(store.getSnapshot().completed).toEqual([DOC_ALPHA]);

  await act(async () => {
    harness.setHistory([FOLDER_TRIPS]);
    harness.emitSyncQueuesInvalidation();
  });
  await waitFor(() => expect(siblingCalls).toBe(2));
  expect(store.getSnapshot().completed).toEqual([FOLDER_TRIPS]);

  unsubThrowing();
  unsubSibling();
  await harness.client.close();
});

test("useDomainDownloadHistory round-trips listDownloadHistory and clearDownloadHistory against the real Rust engine", async () => {
  const scope = createDomainScope();
  const client = await openEngineClientForTest({
    runtimePeerSeed: "download-history-hook-peer",
  });
  const resolvedCommands: Array<{ method: string; result: unknown }> = [];
  const originalDispatch = client.dispatch.bind(client);
  spies.push(
    spyOn(client, "dispatch").mockImplementation(async (command) => {
      const result = await originalDispatch(command);
      if (
        command.method === "listDownloadHistory" ||
        command.method === "clearDownloadHistory"
      ) {
        resolvedCommands.push({ method: command.method, result });
      }
      return result;
    }),
  );
  mockIdentityClient(() => client);
  try {
    const view = renderHook(() => useDomainDownloadHistory(scope));
    await waitFor(() =>
      expect(resolvedCommands).toContainEqual({
        method: "listDownloadHistory",
        result: { items: [], kind: "downloadHistory" },
      }),
    );
    clearEngineDownloadHistory(client);
    await waitFor(() =>
      expect(resolvedCommands).toContainEqual({
        method: "clearDownloadHistory",
        result: { cleared: false, kind: "downloadHistoryCleared" },
      }),
    );
    expect(view.result.current.completed).toEqual([]);
  } finally {
    await client.close();
  }
});
