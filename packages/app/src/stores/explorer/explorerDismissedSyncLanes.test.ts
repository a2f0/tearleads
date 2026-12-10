import { expect, test } from "bun:test";
import {
  createDomainScope,
  type DomainSyncSnapshot,
  type SyncLaneSnapshot,
  type SyncLaneStatus,
} from "@tearleads/client-sdk";
import {
  filterDismissedSyncLanes,
  getOrCreateExplorerDismissedSyncLanes,
} from "./explorerDismissedSyncLanes";

function createLane(input: {
  key: string;
  lastActionAt?: string;
  lastCompletedAt?: string | null;
  registrationIndex?: number;
  runCount?: number;
  status: SyncLaneStatus;
}): SyncLaneSnapshot {
  const completedAt =
    input.lastCompletedAt !== undefined
      ? input.lastCompletedAt
      : input.status === "complete"
        ? "2026-12-10T00:00:00.000Z"
        : null;
  return {
    blobStorageKey: null,
    errorCount: input.status === "error" ? 1 : 0,
    key: input.key,
    label: input.key,
    lastAction: input.status === "complete" ? "completed" : "registered",
    lastActionAt:
      input.lastActionAt ?? completedAt ?? "2026-12-10T00:00:00.000Z",
    lastCompletedAt: completedAt,
    lastError: input.status === "error" ? "boom" : null,
    lastFailedAt: null,
    lastRequestedAt: null,
    lastStartedAt: null,
    phase: "document",
    progress: null,
    registrationIndex: input.registrationIndex ?? 0,
    requestCount: input.runCount ?? 0,
    requested: input.status === "queued",
    runAbandoned: false,
    runCount: input.runCount ?? (input.status === "complete" ? 1 : 0),
    runDurations: null,
    running: input.status === "running",
    status: input.status,
  };
}

function createSnapshot(
  lanes: ReadonlyArray<SyncLaneSnapshot>,
): DomainSyncSnapshot {
  return {
    hasPendingWork: lanes.some(
      (lane) => lane.status === "running" || lane.status === "queued",
    ),
    lanes,
    pumpActive: lanes.some((lane) => lane.status === "running"),
    updatedAt: "2026-12-10T00:00:00.000Z",
  };
}

test("dismisses only complete lanes and keeps non-complete lanes visible", () => {
  const scope = createDomainScope();
  const store = getOrCreateExplorerDismissedSyncLanes(scope);
  const snapshot = createSnapshot([
    createLane({
      key: "documents:done",
      registrationIndex: 0,
      status: "complete",
    }),
    createLane({
      key: "documents:running",
      registrationIndex: 1,
      status: "running",
    }),
    createLane({
      key: "documents:queued",
      registrationIndex: 2,
      status: "queued",
    }),
    createLane({
      key: "documents:error",
      registrationIndex: 3,
      status: "error",
    }),
    createLane({ key: "documents:idle", registrationIndex: 4, status: "idle" }),
  ]);

  store.dismissCompleted(snapshot.lanes);
  const filtered = filterDismissedSyncLanes(snapshot, store.getSnapshot());
  expect(filtered.lanes.map((lane) => lane.key)).toEqual([
    "documents:running",
    "documents:queued",
    "documents:error",
    "documents:idle",
  ]);
});

test("a cleared lane reappears when it runs again or completes a newer run", () => {
  const scope = createDomainScope();
  const store = getOrCreateExplorerDismissedSyncLanes(scope);
  const first = createLane({
    key: "documents:alpha",
    lastActionAt: "2026-12-10T00:00:01.000Z",
    lastCompletedAt: "2026-12-10T00:00:01.000Z",
    registrationIndex: 0,
    runCount: 1,
    status: "complete",
  });
  store.dismissCompleted([first]);
  expect(
    filterDismissedSyncLanes(createSnapshot([first]), store.getSnapshot())
      .lanes,
  ).toEqual([]);

  const rerun = createLane({
    key: "documents:alpha",
    lastActionAt: "2026-12-10T00:00:02.000Z",
    lastCompletedAt: "2026-12-10T00:00:02.000Z",
    registrationIndex: 0,
    runCount: 2,
    status: "complete",
  });
  expect(
    filterDismissedSyncLanes(createSnapshot([rerun]), store.getSnapshot())
      .lanes,
  ).toEqual([rerun]);
});

test("recreated upload lane with the same key and runCount reappears via registrationIndex", () => {
  const scope = createDomainScope();
  const store = getOrCreateExplorerDismissedSyncLanes(scope);
  const original = createLane({
    key: "blob-upload:slot-1",
    lastActionAt: "2026-12-10T00:00:01.000Z",
    lastCompletedAt: "2026-12-10T00:00:01.000Z",
    registrationIndex: 2,
    runCount: 1,
    status: "complete",
  });
  store.dismissCompleted([original]);

  const recreated = createLane({
    key: "blob-upload:slot-1",
    lastActionAt: "2026-12-10T00:00:01.000Z",
    lastCompletedAt: "2026-12-10T00:00:01.000Z",
    registrationIndex: 15,
    runCount: 1,
    status: "complete",
  });
  expect(
    filterDismissedSyncLanes(createSnapshot([recreated]), store.getSnapshot())
      .lanes,
  ).toEqual([recreated]);
});

test("subsequent clears keep earlier cleared lanes hidden and skip no-op notifications", () => {
  const scope = createDomainScope();
  const store = getOrCreateExplorerDismissedSyncLanes(scope);
  let notifications = 0;
  store.subscribe(() => {
    notifications += 1;
  });

  const alpha = createLane({
    key: "documents:alpha",
    registrationIndex: 0,
    status: "complete",
  });
  const beta = createLane({
    key: "documents:beta",
    registrationIndex: 1,
    status: "complete",
  });

  store.dismissCompleted([]);
  expect(notifications).toBe(0);

  store.dismissCompleted([alpha]);
  expect(notifications).toBe(1);

  // Calling again with no new completions is a no-op.
  store.dismissCompleted([alpha]);
  expect(notifications).toBe(1);

  // Clearing once beta completes keeps alpha hidden too.
  store.dismissCompleted([alpha, beta]);
  expect(notifications).toBe(2);
  expect(
    filterDismissedSyncLanes(createSnapshot([alpha, beta]), store.getSnapshot())
      .lanes,
  ).toEqual([]);
});

test("dismissals are isolated per domain scope and preserve snapshot identity when unfiltered", () => {
  const scopeA = createDomainScope();
  const scopeB = createDomainScope();
  const alpha = createLane({ key: "documents:alpha", status: "complete" });
  const snapshot = createSnapshot([alpha]);

  getOrCreateExplorerDismissedSyncLanes(scopeA).dismissCompleted(
    snapshot.lanes,
  );

  expect(
    filterDismissedSyncLanes(
      snapshot,
      getOrCreateExplorerDismissedSyncLanes(scopeB).getSnapshot(),
    ),
  ).toBe(snapshot);
});
