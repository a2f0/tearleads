import { expect, test } from "bun:test";
import { DESCRIBED, NO_LANES, SETTLED } from "./syncStatus.testFixtures";
import {
  describeSyncStatus,
  resolveSyncStatus,
  type SyncStatus,
} from "./syncStatusModel";
import {
  describeSyncStatusDetails,
  describeSyncStatusPopoverTitle,
} from "./syncStatusPopoverModel";

test("resolveSyncStatus orders offline and reconnecting calmly below hard errors and billing", () => {
  const cases: ReadonlyArray<
    readonly [Partial<Parameters<typeof resolveSyncStatus>[0]>, SyncStatus]
  > = [
    [{ online: false }, "offline"],
    [
      {
        online: false,
        pendingWriteCount: 3,
        reconnecting: true,
        syncActive: true,
      },
      "offline",
    ],
    [{ failedWriteCount: 1, online: false }, "error"],
    [{ billingNeedsAttention: true, online: false }, "billing"],
    [{ online: false, unavailableReason: "locked" }, "inactive"],
    [{ reconnecting: true }, "reconnecting"],
    [
      { pendingWriteCount: 2, reconnecting: true, syncActive: true },
      "reconnecting",
    ],
    [{ failedLaneCount: 1, reconnecting: true }, "error"],
  ];
  for (const [overrides, expected] of cases) {
    expect(resolveSyncStatus({ ...SETTLED, ...overrides })).toBe(expected);
  }
});

test("describeSyncStatus uses calm offline/reconnecting copy and humanizes refusal codes", () => {
  const cases: ReadonlyArray<
    readonly [Partial<Parameters<typeof describeSyncStatus>[0]>, string]
  > = [
    [
      { online: false, pendingWriteCount: 0, status: "offline" },
      "Offline — all changes synced",
    ],
    [
      { online: false, pendingWriteCount: 1, status: "offline" },
      "Offline — 1 change saved on this device",
    ],
    [
      { online: false, pendingWriteCount: 4, status: "offline" },
      "Offline — 4 changes saved on this device",
    ],
    [
      { pendingWriteCount: 0, status: "reconnecting" },
      "Can't reach server — retrying automatically",
    ],
    [
      { pendingWriteCount: 1, status: "reconnecting" },
      "Can't reach server — 1 change waiting",
    ],
    [
      { pendingWriteCount: 3, status: "reconnecting" },
      "Can't reach server — 3 changes waiting",
    ],
    [
      {
        failedLaneCount: 1,
        firstLaneError: "server_rejected",
        status: "error",
      },
      "1 sync task failed — Server rejected the sync request",
    ],
    [
      {
        failedLaneCount: 2,
        firstLaneError: "write_access_denied",
        status: "error",
      },
      "2 sync tasks failed — Write access revoked",
    ],
  ];
  for (const [overrides, expected] of cases) {
    expect(
      describeSyncStatus({
        ...DESCRIBED,
        status: "synced",
        ...overrides,
      }),
    ).toBe(expected);
  }
});

test("popover title and details reflect offline downloads and reconnecting retries cleanly", () => {
  const offlineBase = {
    canSync: false,
    downloads: {
      failed: 0,
      firstError: null,
      pending: 4,
      status: "read" as const,
    },
    lanes: NO_LANES,
    online: false,
    pausedOrganizationCount: 0,
    status: "offline" as const,
    unavailableReason: null,
    uploadingFileCount: 0,
  };
  expect(
    describeSyncStatusPopoverTitle({
      ...offlineBase,
      title: "Offline — all changes synced",
    }),
  ).toBe("Downloads waiting (offline)");
  expect(
    describeSyncStatusPopoverTitle({
      ...offlineBase,
      title: "Offline — 2 changes saved on this device",
    }),
  ).toBe("Offline — 2 changes saved on this device");

  expect(
    describeSyncStatusDetails({
      downloads: { failed: 0, firstError: null, pending: 0, status: "read" },
      lanes: NO_LANES,
      pausedOrganizationCount: 0,
      pendingWriteCount: 1,
      reconnecting: true,
      unavailableReason: null,
      uploadingFileCount: 0,
    }),
  ).toEqual([
    "Changes to upload: 1",
    "Downloads: none waiting",
    "Sync tasks: retrying",
  ]);
});
