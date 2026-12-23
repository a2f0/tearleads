import { afterEach, expect, mock, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  createDomainScope,
  createEngineClient,
  type EngineSliceSnapshot,
  type EngineTransport,
  type EngineTransportPushHandlers,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "../../providers/engine/EngineProvider";
import { AppHostConfigProvider } from "../../providers/host/AppHostConfigProvider";
import { createQueueReadStore } from "./queueReadStore";
import { useQueueRead } from "./useQueueRead";
import {
  EMPTY_RECOVERY_SUMMARY,
  type RecoverySummaryReadState,
  useRecoverySummary,
} from "./useRecoverySummary";

afterEach(cleanup);

test("useRecoverySummary projects partial live Rust sync-queues slice when legacy SQLite is disabled", async () => {
  let revision = 1;
  let intents: EngineSliceSnapshot<"sync-queues">["state"]["intents"] = [
    {
      createdAt: "2026-01-01T00:00:00Z",
      failureCode: null,
      holdKind: null,
      holdSince: null,
      id: "intent-1",
      intentType: "container.move",
      lane: "container.move",
      lastAttemptedAt: null,
      lastError: null,
      localId: null,
      sourceContainerId: "root",
      subjectId: "folder-1",
      syncStatus: "unavailable",
      targetContainerId: "missing-parent",
      updatedAt: "2026-01-01T00:00:00Z",
    },
  ];
  let notices: EngineSliceSnapshot<"sync-queues">["state"]["notices"] = [
    {
      createdAt: "2026-01-01T00:00:00Z",
      id: "notice-1",
      kind: "refusal",
      message: "Move refused",
      objectId: "folder-1",
      organizationId: "org-1",
      refusalCode: "conflict",
    },
    {
      createdAt: "2026-01-01T00:00:00Z",
      id: "notice-2",
      kind: "refusal",
      message: "Detached org notice",
      objectId: "doc-9",
      organizationId: "org-detached",
      refusalCode: "access_revoked",
    },
  ];
  let pushHandlers: EngineTransportPushHandlers | null = null;

  const transport: EngineTransport = {
    async close() {},
    async execute(command) {
      if (
        command.method === "getSliceSnapshot" &&
        command.slice === "sync-queues"
      ) {
        const snapshot: EngineSliceSnapshot<"sync-queues"> = {
          revision,
          slice: "sync-queues",
          state: { intents, notices, syncStatus: null },
        };
        return { kind: "sliceSnapshot", snapshot };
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

  const domainScope = createDomainScope();
  const getRecoverySummary = mock(async () => EMPTY_RECOVERY_SUMMARY);
  const documentQueries = {
    getRecoverySummary,
  } as unknown as Pick<ContainerDocumentQueries, "getRecoverySummary">;

  const captured: {
    host: EngineHostContextValue | null;
    recovery: RecoverySummaryReadState | null;
  } = {
    host: null,
    recovery: null,
  };

  function Probe() {
    captured.host = useOptionalEngineHost();
    captured.recovery = useRecoverySummary({
      accessibleOrganizationIds: ["org-1"],
      currentOrganizationId: "org-1",
      dbReady: false,
      documentQueries,
      domainScope,
    });
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => createEngineClient(transport),
    wsUrl: "ws://localhost:3001/events",
  });

  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <EngineProvider>
        <Probe />
      </EngineProvider>
    </AppHostConfigProvider>,
  );

  // Legacy mode with dbReady=false: not loaded, engineSlice is null.
  expect(captured.recovery?.engineSlice).toBeNull();
  expect(captured.recovery?.loaded).toBe(false);
  expect(captured.recovery?.partial).toBe(false);

  // Open Rust engine: recovery projects live sync-queues slice and marks partial=true.
  await act(async () => {
    await captured.host?.open({
      dbName: "sync-queues-slice-test",
      key: "k",
      persistence: "memory",
      scopeKey: "alice",
    });
  });

  await waitFor(() => {
    expect(captured.recovery?.engineSlice?.status).toBe("ready");
    expect(captured.recovery?.partial).toBe(true);
    expect(captured.recovery?.summary).toEqual({
      activeOrgItemCount: 2,
      detachedOrgItemCount: 1,
      noticeCount: 2,
      orphanedDocumentCount: 0,
      pendingFolderMoveCount: 1,
      retainedFolderCount: 0,
      totalCount: 3,
    });
  });
  expect(getRecoverySummary.mock.calls.length).toBe(0);

  // Push invalidation refreshes partial recovery summary reactively.
  revision = 2;
  intents = [];
  notices = [
    {
      createdAt: "2026-01-01T00:00:00Z",
      id: "notice-3",
      kind: "refusal",
      message: "Updated notice",
      objectId: "doc-2",
      organizationId: "org-1",
      refusalCode: "conflict",
    },
  ];
  act(() => {
    pushHandlers?.onInvalidateSlices?.(["sync-queues"]);
  });

  await waitFor(() => {
    expect(captured.recovery?.engineSlice?.revision).toBe(2);
    expect(captured.recovery?.summary).toEqual({
      activeOrgItemCount: 1,
      detachedOrgItemCount: 0,
      noticeCount: 1,
      orphanedDocumentCount: 0,
      pendingFolderMoveCount: 0,
      retainedFolderCount: 0,
      totalCount: 1,
    });
  });

  // Closing the Rust engine clears engineSlice and resets to unloaded legacy state.
  await act(async () => {
    await captured.host?.close();
  });
  await waitFor(() => {
    expect(captured.recovery?.engineSlice).toBeNull();
    expect(captured.recovery?.loaded).toBe(false);
    expect(captured.recovery?.partial).toBe(false);
  });

  view.unmount();
});

test("useRecoverySummary preserves full SQLite counts when dbReady and useQueueRead deduplicates shared refreshes", async () => {
  let revision = 1;
  let pushHandlers: EngineTransportPushHandlers | null = null;

  const transport: EngineTransport = {
    async close() {},
    async execute(command) {
      if (
        command.method === "getSliceSnapshot" &&
        command.slice === "sync-queues"
      ) {
        const snapshot: EngineSliceSnapshot<"sync-queues"> = {
          revision,
          slice: "sync-queues",
          state: { intents: [], notices: [], syncStatus: null },
        };
        return { kind: "sliceSnapshot", snapshot };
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

  const domainScope = createDomainScope();
  let orphanCount = 7;
  const getRecoverySummary = mock(async () => ({
    ...EMPTY_RECOVERY_SUMMARY,
    activeOrgItemCount: orphanCount,
    orphanedDocumentCount: orphanCount,
    totalCount: orphanCount,
  }));
  const documentQueries = {
    getRecoverySummary,
  } as unknown as Pick<ContainerDocumentQueries, "getRecoverySummary">;

  let queueReads = 0;
  const queueStore = createQueueReadStore<string, string>({
    coalesceMs: 10,
    read: async () => {
      queueReads += 1;
      return [`read-${queueReads}`];
    },
    subscribeToChanges: () => () => undefined,
  });

  const captured: {
    host: EngineHostContextValue | null;
    queueItemsA: ReadonlyArray<string>;
    queueItemsB: ReadonlyArray<string>;
    recovery: RecoverySummaryReadState | null;
  } = {
    host: null,
    queueItemsA: [],
    queueItemsB: [],
    recovery: null,
  };

  function Probe() {
    captured.host = useOptionalEngineHost();
    captured.recovery = useRecoverySummary({
      accessibleOrganizationIds: ["org-1"],
      currentOrganizationId: "org-1",
      dbReady: true,
      documentQueries,
      domainScope,
    });
    const queueA = useQueueRead(queueStore, "db");
    const queueB = useQueueRead(queueStore, "db");
    captured.queueItemsA = queueA.status === "ready" ? queueA.items : [];
    captured.queueItemsB = queueB.status === "ready" ? queueB.items : [];
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => createEngineClient(transport),
    wsUrl: "ws://localhost:3001/events",
  });

  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <EngineProvider>
        <Probe />
      </EngineProvider>
    </AppHostConfigProvider>,
  );

  await waitFor(() => {
    expect(captured.recovery?.loaded).toBe(true);
    expect(captured.recovery?.summary.orphanedDocumentCount).toBe(7);
    expect(captured.recovery?.partial).toBe(false);
    expect(captured.queueItemsA).toEqual(["read-1"]);
    expect(captured.queueItemsB).toEqual(["read-1"]);
  });

  await act(async () => {
    await captured.host?.open({
      dbName: "sync-queues-dual-read-test",
      key: "k",
      persistence: "memory",
      scopeKey: "alice",
    });
  });

  await waitFor(() => {
    expect(captured.recovery?.engineSlice?.status).toBe("ready");
  });
  // Full SQLite counts remain intact (not overwritten with 0 orphans).
  expect(captured.recovery?.partial).toBe(false);
  expect(captured.recovery?.summary.orphanedDocumentCount).toBe(7);

  // Invalidation refreshes SQLite recovery and triggers ONLY ONE queue read across
  // both mounted useQueueRead consumers sharing the store.
  orphanCount = 4;
  revision = 2;
  act(() => {
    pushHandlers?.onInvalidateSlices?.(["sync-queues"]);
  });

  await waitFor(() => {
    expect(captured.recovery?.engineSlice?.revision).toBe(2);
    expect(captured.recovery?.summary.orphanedDocumentCount).toBe(4);
    expect(captured.queueItemsA).toEqual(["read-2"]);
    expect(captured.queueItemsB).toEqual(["read-2"]);
  });
  expect(queueReads).toBe(2);

  view.unmount();
});
