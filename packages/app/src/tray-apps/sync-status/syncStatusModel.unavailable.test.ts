import { expect, test } from "bun:test";
import { DESCRIBED, NO_LANES, SETTLED } from "./syncStatus.testFixtures";
import {
  describeSyncStatus,
  resolveSyncStatus,
  resolveSyncUnavailableReason,
} from "./syncStatusModel";
import {
  describeSyncStatusDetails,
  listSyncStatusActions,
} from "./syncStatusPopoverModel";

const NO_IDENTITY = {
  databaseStatus: "idle",
  engineWait: null,
  hasIdentity: false,
  identityRestoreSettled: true,
  identityTransitionInFlight: false,
  isLocked: false,
} as const;

test("a device with no identity yet has nothing to sync", () => {
  expect(resolveSyncUnavailableReason(NO_IDENTITY)).toBe("no-identity");
});

test("the database is still on its way while the identity is looked for or switched", () => {
  expect(
    resolveSyncUnavailableReason({
      ...NO_IDENTITY,
      identityRestoreSettled: false,
    }),
  ).toBeNull();
  // A switch publishes no keys partway through, before the next identity's.
  expect(
    resolveSyncUnavailableReason({
      ...NO_IDENTITY,
      identityTransitionInFlight: true,
    }),
  ).toBeNull();
  expect(
    resolveSyncUnavailableReason({ ...NO_IDENTITY, hasIdentity: true }),
  ).toBeNull();
});

test("locked keys name their reason, even once the database failed to open", () => {
  expect(resolveSyncUnavailableReason({ ...NO_IDENTITY, isLocked: true })).toBe(
    "locked",
  );
  expect(
    resolveSyncUnavailableReason({
      ...NO_IDENTITY,
      databaseStatus: "error",
      isLocked: true,
    }),
  ).toBe("locked");
});

test("a database that failed to open is still being retried, not given up on", () => {
  expect(
    resolveSyncUnavailableReason({
      ...NO_IDENTITY,
      databaseStatus: "error",
      hasIdentity: true,
    }),
  ).toBeNull();
  expect(
    resolveSyncStatus({ ...SETTLED, ready: false, unavailableReason: null }),
  ).toBe("loading");
});

test("an open database can always be read", () => {
  expect(
    resolveSyncUnavailableReason({ ...NO_IDENTITY, databaseStatus: "ready" }),
  ).toBeNull();
});

test("an open database whose engine is gone is never reported as synced", () => {
  for (const [engineWait, title] of [
    ["other-version", "Not syncing — another tab uses a different version"],
    ["stopped", "Not syncing — the local database stopped"],
  ] as const) {
    const unavailableReason = resolveSyncUnavailableReason({
      ...NO_IDENTITY,
      databaseStatus: "ready",
      engineWait,
      hasIdentity: true,
    });
    const status = resolveSyncStatus({ ...SETTLED, unavailableReason });
    expect(
      describeSyncStatus({ ...DESCRIBED, status, unavailableReason }),
    ).toBe(title);
    expect(
      describeSyncStatusDetails({ ...LOADING_DETAILS, unavailableReason }),
    ).toHaveLength(1);
  }
  expect(
    resolveSyncUnavailableReason({
      ...NO_IDENTITY,
      databaseStatus: "ready",
      engineWait: "busy",
    }),
  ).toBeNull();
});

test("nothing to read is inactive, not loading, whatever else is reported", () => {
  for (const unavailableReason of ["no-identity", "locked"] as const) {
    expect(
      resolveSyncStatus({
        ...SETTLED,
        billingNeedsAttention: true,
        ready: false,
        unavailableReason,
      }),
    ).toBe("inactive");
  }
});

test("an inactive status says why nothing syncs", () => {
  expect(
    describeSyncStatus({
      ...DESCRIBED,
      status: "inactive",
      unavailableReason: "no-identity",
    }),
  ).toBe("Not syncing — this device has no identity yet");
  expect(
    describeSyncStatus({
      ...DESCRIBED,
      status: "inactive",
      unavailableReason: "locked",
    }),
  ).toBe("Not syncing — this device is locked");
});

const LOADING_DETAILS = {
  downloads: { status: "loading" },
  lanes: NO_LANES,
  pausedOrganizationCount: 0,
  pendingWriteCount: 0,
  uploadingFileCount: 0,
} as const;

test("the popover says what would let the device sync instead of checking downloads", () => {
  expect(
    describeSyncStatusDetails({
      ...LOADING_DETAILS,
      unavailableReason: "no-identity",
    }),
  ).toEqual(["Create or restore an identity to start syncing."]);
  expect(
    describeSyncStatusDetails({
      ...LOADING_DETAILS,
      unavailableReason: "locked",
    }),
  ).toEqual(["Unlock this device to read and sync its data."]);
  expect(
    describeSyncStatusDetails({ ...LOADING_DETAILS, unavailableReason: null }),
  ).toContain("Downloads: checking…");
});

test("the popover offers no view of a queue the device cannot read", () => {
  expect(
    listSyncStatusActions({
      billingBlock: "other",
      canSync: true,
      unavailableReason: "locked",
    }),
  ).toEqual([]);
});
