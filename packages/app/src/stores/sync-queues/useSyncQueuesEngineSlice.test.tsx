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
import { createAppHostConfig } from "../../host/AppHostConfig";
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

test("useRecoverySummary and useQueueRead consume live Rust sync-queues slice with push invalidations and fallback when closed", async () => {
  let revision = 1;
  let intents: EngineSliceSnapshot<"sync-queues">["state"]["intents"] = [
    {
      createdAt: "2026-01-01T00:00:00Z",
      failureCode: null,
      holdKind: null,
      holdSince: null,
      id: "intent-1",
      intentType: "container.move",
      lane: "container-move",
      lastError: null,
      localId: null,
      sourceContainerId: "root",
      subjectId: "folder-1",
      syncStatus: "pending",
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
  const getRecoverySummary = mock(async () => ({
    ...EMPTY_RECOVERY_SUMMARY,
    activeOrgItemCount: 7,
    orphanedDocumentCount: 7,
    totalCount: 7,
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
    queueItems: ReadonlyArray<string>;
    recovery: RecoverySummaryReadState | null;
  } = {
    host: null,
    queueItems: [],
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
    const queueState = useQueueRead(queueStore, "db");
    captured.queueItems = queueState.status === "ready" ? queueState.items : [];
    return null;
  }

  const hostConfig = createAppHostConfig({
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

  // Legacy mode: reads from legacy documentQueries.
  await waitFor(() => {
    expect(captured.recovery?.loaded).toBe(true);
    expect(captured.recovery?.summary.totalCount).toBe(7);
    expect(captured.queueItems).toEqual(["read-1"]);
  });
  expect(captured.recovery?.engineSlice).toBeNull();

  // Open Rust engine: recovery switches to live sync-queues slice without extra legacy reads.
  const legacyReadsBeforeOpen = getRecoverySummary.mock.calls.length;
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
  expect(getRecoverySummary.mock.calls.length).toBe(legacyReadsBeforeOpen);

  // Push invalidation refreshes both recovery summary and watched queue store.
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
    expect(captured.queueItems).toEqual(["read-2"]);
  });

  // Closing the Rust engine seamlessly falls back to legacy SQLite recovery.
  await act(async () => {
    await captured.host?.close();
  });

  await waitFor(() => {
    expect(captured.recovery?.engineSlice).toBeNull();
    expect(captured.recovery?.summary.totalCount).toBe(7);
  });

  view.unmount();
});
