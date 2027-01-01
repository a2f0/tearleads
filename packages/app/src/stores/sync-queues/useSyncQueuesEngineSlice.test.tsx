import { afterEach, expect, mock, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  createDomainScope,
  type EngineSliceSnapshot,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import {
  closeMemoryEngineHost,
  createSliceHostConfig,
  createSliceSnapshotTransport,
  EngineHostOnlyProviders,
  openMemoryEngineHost,
} from "../../../test/helpers/engine/engineSliceTestHarness";
import {
  type EngineHostContextValue,
  useOptionalEngineHost,
} from "../../providers/engine/EngineProvider";
import { createQueueReadStore } from "./queueReadStore";
import { useQueueRead } from "./useQueueRead";
import {
  EMPTY_RECOVERY_SUMMARY,
  type RecoverySummaryReadState,
  useRecoverySummary,
} from "./useRecoverySummary";

afterEach(cleanup);

function useOrgRecoverySummary(
  dbReady: boolean,
  documentQueries: Pick<ContainerDocumentQueries, "getRecoverySummary">,
  domainScope: ReturnType<typeof createDomainScope>,
): RecoverySummaryReadState {
  return useRecoverySummary({
    accessibleOrganizationIds: ["org-1"],
    currentOrganizationId: "org-1",
    dbReady,
    documentQueries,
    domainScope,
  });
}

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
  const { invalidate, transport } = createSliceSnapshotTransport(
    "sync-queues",
    () => ({
      revision,
      slice: "sync-queues",
      state: { intents, notices, syncStatus: null },
    }),
  );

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
    captured.recovery = useOrgRecoverySummary(
      false,
      documentQueries,
      domainScope,
    );
    return null;
  }

  const hostConfig = createSliceHostConfig(transport);
  const view = render(
    <EngineHostOnlyProviders hostConfig={hostConfig}>
      <Probe />
    </EngineHostOnlyProviders>,
  );

  // Legacy mode with dbReady=false: not loaded, engineSlice is null.
  expect(captured.recovery?.engineSlice).toBeNull();
  expect(captured.recovery?.loaded).toBe(false);
  expect(captured.recovery?.partial).toBe(false);

  // Open Rust engine: recovery projects live sync-queues slice and marks partial=true.
  await openMemoryEngineHost(captured.host, "sync-queues-slice-test");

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
    invalidate();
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
  await closeMemoryEngineHost(captured.host);
  await waitFor(() => {
    expect(captured.recovery?.engineSlice).toBeNull();
    expect(captured.recovery?.loaded).toBe(false);
    expect(captured.recovery?.partial).toBe(false);
  });

  view.unmount();
});

test("useRecoverySummary preserves full SQLite counts when dbReady and useQueueRead deduplicates shared refreshes", async () => {
  let revision = 1;
  const { invalidate, transport } = createSliceSnapshotTransport(
    "sync-queues",
    () => ({
      revision,
      slice: "sync-queues",
      state: { intents: [], notices: [], syncStatus: null },
    }),
  );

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
    captured.recovery = useOrgRecoverySummary(
      true,
      documentQueries,
      domainScope,
    );
    const queueA = useQueueRead(queueStore, "db");
    const queueB = useQueueRead(queueStore, "db");
    captured.queueItemsA = queueA.status === "ready" ? queueA.items : [];
    captured.queueItemsB = queueB.status === "ready" ? queueB.items : [];
    return null;
  }

  const hostConfig = createSliceHostConfig(transport);
  const view = render(
    <EngineHostOnlyProviders hostConfig={hostConfig}>
      <Probe />
    </EngineHostOnlyProviders>,
  );

  await waitFor(() => {
    expect(captured.recovery?.loaded).toBe(true);
    expect(captured.recovery?.summary.orphanedDocumentCount).toBe(7);
    expect(captured.recovery?.partial).toBe(false);
    expect(captured.queueItemsA).toEqual(["read-1"]);
    expect(captured.queueItemsB).toEqual(["read-1"]);
  });

  await openMemoryEngineHost(captured.host, "sync-queues-dual-read-test");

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
    invalidate();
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
