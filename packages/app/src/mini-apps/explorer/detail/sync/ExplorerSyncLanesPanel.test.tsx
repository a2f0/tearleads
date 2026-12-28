import { afterEach, expect, test } from "bun:test";
import type {
  DomainSyncSnapshot,
  SyncLaneSnapshot,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent } from "@testing-library/react";
import { createElement } from "react";
import { renderInfoPage } from "../../../../../test/helpers/explorer/infoPage";
import {
  createSnapshot,
  lane,
  stubPhoneMatchMedia,
} from "../../../../../test/helpers/explorer/syncPanelFixtures";
import {
  ExplorerSyncLanesPanelView,
  getExplorerSyncLaneProgress,
} from "./ExplorerSyncLanesPanel";

let restorePhoneMatchMedia: (() => void) | null = null;

afterEach(() => {
  cleanup();
  restorePhoneMatchMedia?.();
  restorePhoneMatchMedia = null;
  globalThis.localStorage.clear();
});

function docLane(
  id: string,
  overrides: Partial<SyncLaneSnapshot> = {},
): SyncLaneSnapshot {
  return lane({
    key: `documents:${id}`,
    label: `Document ${id}`,
    phase: "document",
    ...overrides,
  });
}

function renderSyncLanesPanel(input: {
  onOpenLaneDetail?: ((laneKey: string) => void) | undefined;
  phone?: boolean;
  selectedLaneKey?: string | null | undefined;
  snapshot: DomainSyncSnapshot;
}) {
  if (input.phone) {
    restorePhoneMatchMedia = stubPhoneMatchMedia();
  }
  return renderInfoPage(
    createElement(ExplorerSyncLanesPanelView, {
      onOpenLaneDetail: input.onOpenLaneDetail ?? (() => undefined),
      selectedLaneKey: input.selectedLaneKey ?? null,
      snapshot: input.snapshot,
    }),
  );
}

test("ExplorerSyncLanesPanelView renders lane status, progress, and counts", () => {
  const snapshot = createSnapshot([
    docLane("local-1", {
      lastAction: "started",
      requestCount: 1,
      runCount: 1,
      status: "running",
    }),
    docLane("local-2", {
      errorCount: 1,
      lastAction: "failed",
      lastError: "boom",
      requestCount: 2,
      runCount: 2,
      status: "error",
    }),
  ]);

  const view = renderSyncLanesPanel({ snapshot });

  expect(view.getByRole("table", { name: "Sync Lanes" })).toBeTruthy();
  // Both document lanes roll up to the compact "Document" category label in the
  // lane column; the opaque local-id suffix stays out of the list entirely.
  const laneLabels = Array.from(
    view.container.querySelectorAll(".explorer-sync-lane-list-label"),
  );
  expect(laneLabels.map((node) => node.textContent)).toEqual([
    "Document",
    "Document",
  ]);
  expect(view.queryByText("Document local-1")).toBeNull();
  expect(view.queryByText("Document local-2")).toBeNull();
  expect(view.getAllByText("Running").length).toBeGreaterThan(0);
  expect(view.getAllByText("Error").length).toBeGreaterThan(0);
  expect(view.getByText("1 request, 1 run, 0 errors")).toBeTruthy();
  expect(view.getByText("2 requests, 2 runs, 1 error")).toBeTruthy();
  expect(
    view.getAllByRole("progressbar")[0]?.getAttribute("aria-valuenow"),
  ).toBe("65");
});

test.each([
  ["responsive", false],
  ["compact", true],
] as const)(
  "ExplorerSyncLanesPanelView opens lane details from the %s list",
  (_label, phone) => {
    const openedLaneKeys: string[] = [];
    const view = renderSyncLanesPanel({
      onOpenLaneDetail: (laneKey) => openedLaneKeys.push(laneKey),
      phone,
      snapshot: createSnapshot([docLane("local-1")]),
    });

    fireEvent.click(
      view.getByRole("button", { name: "Open lane detail: Document local-1" }),
    );

    expect(openedLaneKeys).toEqual(["documents:local-1"]);
  },
);

test("ExplorerSyncLanesPanelView trims the list to lane and status on phones", () => {
  const snapshot = createSnapshot([
    docLane("local-1", {
      lastAction: "started",
      requestCount: 1,
      runCount: 1,
      status: "running",
    }),
  ]);

  const view = renderSyncLanesPanel({ phone: true, snapshot });

  const headerCells = Array.from(view.container.querySelectorAll("thead th"));
  expect(headerCells.map((cell) => cell.textContent)).toEqual([
    "Lane",
    "Status",
  ]);
  // The lane stays identifiable by its compact category label and the status
  // still reads at a glance...
  expect(view.getByText("Document")).toBeTruthy();
  expect(view.getAllByText("Running").length).toBeGreaterThan(0);
  // ...while the wide-only detail columns and their column menu fall away.
  expect(view.queryByText("1 request, 1 run, 0 errors")).toBeNull();
  expect(view.queryByRole("progressbar")).toBeNull();
  expect(view.queryByRole("button", { name: "Columns" })).toBeNull();
  // Lane + status only, with the lane column flexing, so no width floor applies.
  const table = view.getByRole("table", { name: "Sync Lanes" }) as HTMLElement;
  expect(table.style.minWidth).toBe("");
});

test("ExplorerSyncLanesPanelView opens lane details from a tap on the row body", () => {
  const openedLaneKeys: string[] = [];
  const view = renderSyncLanesPanel({
    onOpenLaneDetail: (laneKey) => openedLaneKeys.push(laneKey),
    phone: true,
    snapshot: createSnapshot([docLane("local-1", { status: "running" })]),
  });

  // Tapping a non-interactive part of the row (the status cell, outside the lane
  // button) still opens the lane. The row's JS onActivate handler owns the hit
  // area instead of a full-row overlay button, so iOS keeps its scroll gesture.
  const statusCell = view.container.querySelector(
    ".explorer-sync-lane-table-row .mini-app-table-cell:last-child",
  );
  if (!(statusCell instanceof HTMLElement)) {
    throw new Error("Expected a status cell in the sync lane row.");
  }
  fireEvent.click(statusCell);

  expect(openedLaneKeys).toEqual(["documents:local-1"]);
});

test("ExplorerSyncLanesPanelView places the column menu in the rightmost status header", () => {
  const view = renderSyncLanesPanel({
    snapshot: createSnapshot([docLane("local-1", { status: "running" })]),
  });
  const headerCells = Array.from(view.container.querySelectorAll("thead th"));
  const columnsButton = view.getByRole("button", { name: "Columns" });
  const table = view.getByRole("table", { name: "Sync Lanes" }) as HTMLElement;

  expect(headerCells.at(-1)?.textContent).toContain("Status");
  expect(headerCells.at(-1)?.contains(columnsButton)).toBe(true);
  // Inline floor = sum of visible columns' fixed rem widths (10+7+11+12+12+7+7).
  // Set explicitly, not via CSS `max-content` (which Firefox sizes from cell
  // content, blowing the columns out); hiding Progress drops its 11rem too.
  expect(table.style.minWidth).toBe("66rem");

  fireEvent.click(columnsButton);
  fireEvent.click(view.getByRole("checkbox", { name: /Progress/u }));

  expect(view.queryByRole("progressbar")).toBeNull();
  expect(table.style.minWidth).toBe("55rem");
});

test("ExplorerSyncLanesPanelView renders lane detail metadata", () => {
  const snapshot = createSnapshot([
    docLane("local-2", {
      errorCount: 1,
      lastAction: "failed",
      lastCompletedAt: "2026-06-15T12:02:00.000Z",
      lastError: "boom",
      lastFailedAt: "2026-06-15T12:03:00.000Z",
      lastRequestedAt: "2026-06-15T12:00:30.000Z",
      lastStartedAt: "2026-06-15T12:01:00.000Z",
      registrationIndex: 4,
      requestCount: 2,
      requested: true,
      runCount: 2,
      status: "error",
    }),
  ]);

  const view = renderSyncLanesPanel({
    selectedLaneKey: "documents:local-2",
    snapshot,
  });

  // The three sections are now tabs; each is a tab button, and the general tab
  // is active on open so its section content renders.
  expect(view.getByRole("tab", { name: "Lane Details" })).toBeTruthy();
  expect(view.getByRole("tab", { name: "Timing" })).toBeTruthy();
  expect(view.getByRole("tab", { name: "Coordinator" })).toBeTruthy();
  // This lane has no multipart progress, so no upload-progress tab.
  expect(view.queryByRole("tab", { name: "Upload Progress" })).toBeNull();
  expect(view.getByText("documents:local-2")).toBeTruthy();
  expect(view.getByText("4")).toBeTruthy();

  // Timing content lives behind its tab.
  fireEvent.click(view.getByRole("tab", { name: "Timing" }));
  expect(view.getByText("boom")).toBeTruthy();
  expect(view.queryByText("documents:local-2")).toBeNull();

  // Coordinator content lives behind its tab.
  fireEvent.click(view.getByRole("tab", { name: "Coordinator" }));
  expect(view.getByText("Pending Work")).toBeTruthy();
  expect(view.getByText("Pump Active")).toBeTruthy();
});

function createMultipartUploadSnapshot(): DomainSyncSnapshot {
  return createSnapshot([
    lane({
      key: "blob-upload:slot-1",
      label: "Upload report.pdf",
      lastAction: "started",
      phase: "blob",
      progress: {
        bytesTotal: 40 * 1024 * 1024,
        bytesUploaded: 24 * 1024 * 1024,
        partsCompleted: 3,
        partsTotal: 5,
      },
      runCount: 1,
      status: "running",
    }),
  ]);
}

test("ExplorerSyncLanesPanelView renders real multipart upload progress", () => {
  const view = renderSyncLanesPanel({
    snapshot: createMultipartUploadSnapshot(),
  });

  // The list rolls the blob-upload lane up to its compact category label; the
  // attachment name stays in the lane detail.
  expect(view.getByText("Blob upload")).toBeTruthy();
  expect(view.queryByText("Upload report.pdf")).toBeNull();
  expect(view.getByText("Blob")).toBeTruthy();
  // 24 MiB of 40 MiB ≈ 60%, derived from bytes rather than the status fallback.
  expect(
    view.getAllByRole("progressbar")[0]?.getAttribute("aria-valuenow"),
  ).toBe("60");
  expect(view.getByText(/3\/5 parts/)).toBeTruthy();
});

test("ExplorerSyncLanesPanelView reveals the upload-progress tab only with multipart progress", () => {
  const view = renderSyncLanesPanel({
    selectedLaneKey: "blob-upload:slot-1",
    snapshot: createMultipartUploadSnapshot(),
  });

  fireEvent.click(view.getByRole("tab", { name: "Upload Progress" }));
  expect(view.getByText("24.0 MB / 40.0 MB")).toBeTruthy();
  expect(view.getByText("3 / 5")).toBeTruthy();
});

test("ExplorerSyncLanesPanelView renders the empty state", () => {
  const view = renderSyncLanesPanel({ snapshot: createSnapshot([]) });

  expect(view.getByText("No sync lanes.")).toBeTruthy();
});

test("getExplorerSyncLaneProgress maps lane statuses to determinate values", () => {
  expect(getExplorerSyncLaneProgress("idle")).toBe(0);
  expect(getExplorerSyncLaneProgress("queued")).toBe(25);
  expect(getExplorerSyncLaneProgress("running")).toBe(65);
  expect(getExplorerSyncLaneProgress("complete")).toBe(100);
  expect(getExplorerSyncLaneProgress("error")).toBe(100);
});
