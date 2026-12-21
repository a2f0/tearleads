import { expect, test } from "bun:test";
import type {
  PendingWriteQueueItem,
  PendingWriteQueueOperation,
} from "@tearleads/client-sdk";
import { DESCRIBED, SETTLED } from "./syncStatus.testFixtures";
import {
  countPendingWrites,
  describeSyncStatus,
  resolveSyncStatus,
  summarizePendingWrites,
} from "./syncStatusModel";
import { describeSyncStatusDetails } from "./syncStatusPopoverModel";

function op(count: number): PendingWriteQueueOperation {
  return {
    byteLength: 0,
    category: null,
    count,
    createdAt: null,
    kind: "update",
    lastAttemptedAt: null,
    lastError: null,
    refusalCode: null,
    status: "pending",
    targetContainerId: null,
    updatedAt: null,
  };
}

function item(
  ...operations: PendingWriteQueueOperation[]
): PendingWriteQueueItem {
  return {
    category: null,
    containerId: null,
    createdAt: null,
    localId: "local",
    name: null,
    namespace: null,
    objectKind: "document",
    operations,
    organizationId: null,
    primaryRefusalCode: null,
    remoteId: null,
    status: "pending",
    updatedAt: null,
  };
}

function failedItem(lastError: string, count = 1): PendingWriteQueueItem {
  return {
    ...item({ ...op(count), lastError }),
    status: "error",
  };
}

test("countPendingWrites is 0 for an empty queue", () => {
  expect(countPendingWrites([])).toBe(0);
});

test("countPendingWrites sums operation counts across items", () => {
  expect(countPendingWrites([item(op(2), op(3)), item(op(1))])).toBe(6);
});

test("resolveSyncStatus is synced when ready with an empty queue", () => {
  expect(
    resolveSyncStatus({
      ...SETTLED,
    }),
  ).toBe("synced");
});

test("resolveSyncStatus is pending when ready with unflushed data", () => {
  expect(
    resolveSyncStatus({
      ...SETTLED,
      pendingWriteCount: 4,
    }),
  ).toBe("pending");
});

test("resolveSyncStatus is loading before the first read resolves", () => {
  expect(
    resolveSyncStatus({
      ...SETTLED,
      ready: false,
    }),
  ).toBe("loading");
});

test("resolveSyncStatus surfaces billing over a pending queue", () => {
  expect(
    resolveSyncStatus({
      ...SETTLED,
      billingNeedsAttention: true,
      pendingWriteCount: 9,
      failedWriteCount: 2,
    }),
  ).toBe("billing");
});

test("resolveSyncStatus surfaces billing even before the queue is read", () => {
  expect(
    resolveSyncStatus({
      ...SETTLED,
      billingNeedsAttention: true,
      ready: false,
    }),
  ).toBe("billing");
});

test("resolveSyncStatus surfaces billing for a non-active organization", () => {
  // The write queue is identity-wide, so another org's 402 strands writes here
  // too — surface the reason instead of an unexplained red "pending" dot.
  expect(
    resolveSyncStatus({
      ...SETTLED,
      otherOrganizationBillingBlocked: true,
      pendingWriteCount: 5,
    }),
  ).toBe("billing");
});

test("describeSyncStatus names another organization as the billing reason", () => {
  // The billing snapshot only covers the active org, so a block elsewhere has
  // no status to name — the active org's own status must not be borrowed.
  expect(
    describeSyncStatus({
      ...DESCRIBED,
      status: "billing",
      billingStatus: "active",
      billingBlockScope: "other",
    }),
  ).toBe("Sync paused for another organization — billing needs attention.");
});

test("describeSyncStatus labels the settled states", () => {
  expect(
    describeSyncStatus({
      ...DESCRIBED,
      status: "loading",
    }),
  ).toBe("Checking sync status…");
  expect(
    describeSyncStatus({
      ...DESCRIBED,
      status: "synced",
    }),
  ).toBe("All changes synced");
});

test("describeSyncStatus uses the singular for one pending change", () => {
  expect(
    describeSyncStatus({
      ...DESCRIBED,
      status: "pending",
      pendingWriteCount: 1,
    }),
  ).toBe("1 change not yet synced");
});

test("describeSyncStatus pluralizes and notes offline for pending changes", () => {
  expect(
    describeSyncStatus({
      ...DESCRIBED,
      status: "pending",
      pendingWriteCount: 3,
      online: false,
    }),
  ).toBe("3 changes not yet synced (offline)");
});

test("describeSyncStatus names an expired trial as the billing reason", () => {
  expect(
    describeSyncStatus({
      ...DESCRIBED,
      status: "billing",
      billingStatus: "trialing",
    }),
  ).toContain("Free trial ended");
});

test("describeSyncStatus explains disabled billing", () => {
  expect(
    describeSyncStatus({
      ...DESCRIBED,
      status: "billing",
      billingStatus: "disabled",
    }),
  ).toContain("Subscription disabled");
});

test("describeSyncStatus falls back to a generic billing message", () => {
  expect(
    describeSyncStatus({
      ...DESCRIBED,
      status: "billing",
      billingStatus: "deleting",
    }),
  ).toBe("Sync paused — billing needs attention.");
});

test("summarizePendingWrites counts failed items and captures the first error", () => {
  const summary = summarizePendingWrites([
    item(op(2)),
    failedItem("Write access denied by the server (403)", 3),
    failedItem("Sync failed (500)"),
  ]);
  expect(summary).toEqual({
    blockedCount: 0,
    count: 6,
    failedCount: 2,
    firstError: "Write access denied by the server (403)",
    heldPlaceCount: 0,
    organizationIds: [],
    twoFactorRequiredCount: 0,
  });
});

test("resolveSyncStatus surfaces error over a merely pending queue", () => {
  expect(
    resolveSyncStatus({
      ...SETTLED,
      pendingWriteCount: 4,
      failedWriteCount: 1,
    }),
  ).toBe("error");
});

test("describeSyncStatus appends the recorded failure to the error label", () => {
  expect(
    describeSyncStatus({
      ...DESCRIBED,
      status: "error",
      pendingWriteCount: 4,
      failedWriteCount: 1,
      firstWriteError: "Write access denied by the server (403)",
    }),
  ).toBe("1 change failed to sync — Write access denied by the server (403)");
  expect(
    describeSyncStatus({
      ...DESCRIBED,
      status: "error",
      pendingWriteCount: 4,
      failedWriteCount: 2,
    }),
  ).toBe("2 changes failed to sync");
});

test("resolveSyncStatus surfaces a failed queue read as error, not loading", () => {
  // The first read never succeeded, so the queue is not loaded — but waiting on
  // a read that keeps failing must not leave the indicator checking forever.
  expect(
    resolveSyncStatus({
      ...SETTLED,
      ready: false,
      queueReadError: "Local database schema is obsolete",
    }),
  ).toBe("error");
});

test("resolveSyncStatus keeps billing over a failed queue read", () => {
  expect(
    resolveSyncStatus({
      ...SETTLED,
      billingNeedsAttention: true,
      ready: false,
      queueReadError: "Local database schema is obsolete",
    }),
  ).toBe("billing");
});

test("describeSyncStatus names the queue read failure over stale failed writes", () => {
  expect(
    describeSyncStatus({
      ...DESCRIBED,
      status: "error",
      pendingWriteCount: 4,
      failedWriteCount: 1,
      firstWriteError: "Write access denied by the server (403)",
      queueReadError: "Local database schema is obsolete",
    }),
  ).toBe("Unable to check sync status — Local database schema is obsolete");
});

test("describeSyncStatus names a sync pause as why changes are waiting", () => {
  const pending = {
    ...DESCRIBED,
    status: "pending",
    pendingWriteCount: 2,
  } as const;
  const paused = { syncPaused: true, writesPaused: true } as const;

  expect(describeSyncStatus({ ...pending, ...paused, online: true })).toBe(
    "2 changes not yet synced (sync is paused for an organization)",
  );
  // Offline is the nearer reason: nothing would send even without the pause.
  expect(describeSyncStatus({ ...pending, ...paused, online: false })).toBe(
    "2 changes not yet synced (offline)",
  );
});

test("summarizePendingWrites and sync popover surface folder_place_changed holds", () => {
  const heldItem = item({
    ...op(1),
    category: "sync-problem",
    refusalCode: "folder_place_changed",
    status: "blocked",
  });
  const summary = summarizePendingWrites([
    {
      ...heldItem,
      category: "sync-problem",
      heldPlace: {
        containerIds: ["shared-id", "plans-id"],
        containerNames: ["Shared Space", "Plans"],
        heldPath: "plans-id/shared-id//",
      },
      primaryRefusalCode: "folder_place_changed",
      status: "blocked",
    },
  ]);
  expect(summary.heldPlaceCount).toBe(1);
  const details = describeSyncStatusDetails({
    blockedWriteCount: summary.blockedCount,
    downloads: { failed: 0, firstError: null, pending: 0, status: "read" },
    failedWriteCount: summary.failedCount,
    heldPlaceCount: summary.heldPlaceCount,
    lanes: { failed: 0, firstError: null, running: 0 },
    pausedOrganizationCount: 0,
    pendingWriteCount: summary.count,
    unavailableReason: null,
    uploadingFileCount: 0,
  });
  expect(details).toContain("1 change waiting to confirm folder location");
});
