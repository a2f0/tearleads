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

function createCompletedLaneAt(
  key: string,
  timestamp: string,
  registrationIndex: number,
  runCount: number,
): SyncLaneSnapshot {
  return createLane({
    key,
    lastActionAt: timestamp,
    lastCompletedAt: timestamp,
    registrationIndex,
    runCount,
    status: "complete",
  });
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

function visibleLanesFor(
  store: ReturnType<typeof getOrCreateExplorerDismissedSyncLanes>,
  lanes: ReadonlyArray<SyncLaneSnapshot>,
) {
  return filterDismissedSyncLanes(createSnapshot(lanes), store.getSnapshot())
    .lanes;
}

test("dismisses only complete lanes and keeps non-complete lanes visible", () => {
  const store = getOrCreateExplorerDismissedSyncLanes(createDomainScope());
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

function expectReappearsAfterDismiss(
  initial: SyncLaneSnapshot,
  next: SyncLaneSnapshot,
) {
  const store = getOrCreateExplorerDismissedSyncLanes(createDomainScope());
  store.dismissCompleted([initial]);
  expect(visibleLanesFor(store, [initial])).toEqual([]);
  expect(visibleLanesFor(store, [next])).toEqual([next]);
}

test("a cleared lane reappears when it runs again or completes a newer run", () => {
  expectReappearsAfterDismiss(
    createCompletedLaneAt("documents:alpha", "2026-12-10T00:00:01.000Z", 0, 1),
    createCompletedLaneAt("documents:alpha", "2026-12-10T00:00:02.000Z", 0, 2),
  );
});

test("recreated upload lane with the same key and runCount reappears via registrationIndex", () => {
  expectReappearsAfterDismiss(
    createCompletedLaneAt(
      "blob-upload:slot-1",
      "2026-12-10T00:00:01.000Z",
      2,
      1,
    ),
    createCompletedLaneAt(
      "blob-upload:slot-1",
      "2026-12-10T00:00:01.000Z",
      15,
      1,
    ),
  );
});

test("subsequent clears keep earlier cleared lanes hidden and skip no-op notifications", () => {
  const store = getOrCreateExplorerDismissedSyncLanes(createDomainScope());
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
  expect(visibleLanesFor(store, [alpha, beta])).toEqual([]);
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
