import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  SyncStatusPopoverBody,
  type SyncStatusViewRequest,
} from "./SyncStatusPopoverBody";
import type { SyncStatusResult } from "./useSyncStatus";

afterEach(cleanup);

const SYNCED: SyncStatusResult = {
  unavailableReason: null,
  billingBlock: null,
  lanes: { failed: 0, firstError: null, running: 0 },
  pausedOrganizationCount: 0,
  pendingWriteCount: 0,
  queueReadFailed: false,
  status: "synced",
  title: "All changes synced",
};

function renderBody(
  overrides: Partial<Parameters<typeof SyncStatusPopoverBody>[0]> = {},
) {
  const handlers = {
    onClose: mock(() => {}),
    onOpenView: mock((_request: SyncStatusViewRequest) => {}),
    onSyncNow: mock(() => {}),
  };
  const view = render(
    <SyncStatusPopoverBody
      canSync
      downloads={{ failed: 0, firstError: null, pending: 0, status: "read" }}
      online
      sync={SYNCED}
      uploadingFileCount={0}
      {...handlers}
      {...overrides}
    />,
  );
  return { ...handlers, view };
}

test("Sync now requests sync and closes the popover", () => {
  const { onClose, onOpenView, onSyncNow, view } = renderBody();
  fireEvent.click(view.getByRole("button", { name: "Sync now" }));
  expect(onSyncNow).toHaveBeenCalledTimes(1);
  expect(onOpenView).not.toHaveBeenCalled();
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("each view link opens the path its destination writes", () => {
  const { onClose, onOpenView, view } = renderBody({
    downloads: { failed: 1, firstError: "x", pending: 2, status: "read" },
    sync: {
      ...SYNCED,
      blockedWriteCount: 1,
      failedWriteCount: 1,
      lanes: { failed: 1, firstError: "x", running: 0 },
      pendingWriteCount: 1,
      recoveryItemCount: 2,
      recoveryNoticeCount: 1,
      status: "error",
      twoFactorRequiredCount: 1,
    },
    uploadingFileCount: 1,
  });
  for (const name of [
    "Enable 2FA",
    "Open Recovery",
    "Open Outgoing",
    "View downloads",
    "View sync lanes",
  ])
    fireEvent.click(view.getByRole("button", { name }));
  expect(onOpenView.mock.calls).toEqual([
    [{ appId: "identity-manager", pathSegments: ["two-factor"] }],
    [
      {
        appId: "explorer",
        pathSegments: ["containers", "explorer:orphaned-documents"],
      },
    ],
    [{ appId: "explorer", pathSegments: ["outgoing"] }],
    [{ appId: "explorer", pathSegments: ["incoming"] }],
    [{ appId: "explorer", pathSegments: ["sync"] }],
  ]);
  expect(onClose).toHaveBeenCalledTimes(5);
  expect(view.getByText("1 change failed · 1 change blocked")).toBeTruthy();
  expect(view.getByText("2 items in Recovery")).toBeTruthy();
  expect(view.getByText("1 sync notice")).toBeTruthy();
});

test("Sync now is not offered when sync cannot run, and billing links instead", () => {
  const offline = renderBody({ canSync: false });
  expect(offline.view.queryByRole("button", { name: "Sync now" })).toBeNull();
  cleanup();

  const billing = renderBody({
    sync: { ...SYNCED, billingBlock: "active", status: "billing" },
  });
  expect(billing.view.queryByRole("button", { name: "Sync now" })).toBeNull();
  fireEvent.click(billing.view.getByRole("button", { name: "Update billing" }));
  expect(billing.onOpenView).toHaveBeenCalledWith({
    appId: "org-manager",
    pathSegments: ["billing"],
  });
  cleanup();

  // Another organization's lapse blocks only its own sync, so the rest can
  // still be synced now.
  const other = renderBody({
    sync: { ...SYNCED, billingBlock: "other", status: "billing" },
  });
  expect(other.view.getByRole("button", { name: "Sync now" })).toBeTruthy();
  expect(
    other.view.getByRole("button", { name: "Update billing" }),
  ).toBeTruthy();
});

test("View downloads stays mounted and header avoids All changes synced while downloads drain", () => {
  const { view } = renderBody({
    downloads: { failed: 0, firstError: null, pending: 8, status: "read" },
    sync: {
      ...SYNCED,
      lanes: { failed: 0, firstError: null, running: 2 },
    },
  });

  const actionLabels = () =>
    view.getAllByRole("button").map((button) => button.textContent);
  const detailCount = () =>
    view.container.querySelectorAll(".sync-status-popover-details li").length;

  expect(view.getByText("Downloading updates…")).toBeTruthy();
  expect(view.queryByText("All changes synced")).toBeNull();
  expect(actionLabels()).toEqual([
    "Sync now",
    "Open Outgoing",
    "View downloads",
    "View sync lanes",
  ]);
  expect(detailCount()).toBe(3);

  view.rerender(
    <SyncStatusPopoverBody
      canSync
      downloads={{ failed: 0, firstError: null, pending: 0, status: "read" }}
      onClose={() => {}}
      onOpenView={() => {}}
      onSyncNow={() => {}}
      online
      sync={SYNCED}
      uploadingFileCount={0}
    />,
  );

  expect(view.getByText("All changes synced")).toBeTruthy();
  expect(actionLabels()).toEqual([
    "Sync now",
    "Open Outgoing",
    "View downloads",
    "View sync lanes",
  ]);
  expect(detailCount()).toBe(3);
});

test("pending downloads distinguish online-unavailable from offline in the popover header", () => {
  const pendingDownloads = {
    failed: 0,
    firstError: null,
    pending: 3,
    status: "read",
  } as const;
  const signedOutOnline = renderBody({
    canSync: false,
    downloads: pendingDownloads,
    online: true,
  });
  expect(signedOutOnline.view.getByText("Downloads waiting")).toBeTruthy();
  cleanup();

  const offline = renderBody({
    canSync: false,
    downloads: pendingDownloads,
    online: false,
  });
  expect(offline.view.getByText("Downloads waiting (offline)")).toBeTruthy();
});

test("reconnecting shows Retry now and Sync tasks: retrying, and clicking triggers syncNow", () => {
  const { onClose, onSyncNow, view } = renderBody({
    sync: {
      ...SYNCED,
      pendingWriteCount: 2,
      reconnecting: true,
      status: "reconnecting",
      title: "Can't reach server — 2 changes waiting",
    },
  });

  expect(view.getByText("Can't reach server — 2 changes waiting")).toBeTruthy();
  expect(view.getByText("Sync tasks: retrying")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Sync now" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Retry now" }));
  expect(onSyncNow).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledTimes(1);
});
