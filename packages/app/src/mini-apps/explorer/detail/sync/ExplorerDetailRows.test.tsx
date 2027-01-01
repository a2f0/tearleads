import { afterEach, expect, test } from "bun:test";
import type { SyncLaneSnapshot } from "@tearleads/client-sdk";
import {
  cleanup,
  fireEvent,
  type RenderResult,
  render,
} from "@testing-library/react";
import { renderInfoPage } from "../../../../../test/helpers/explorer/infoPage";
import {
  item,
  operation,
} from "../../../../../test/helpers/explorer/syncPanelFixtures";
import { formatMiniAppDateTime } from "../../../../utils/formatMiniAppDate";
import { EXPLORER_LABELS as LABELS } from "../../labels";
import { ExplorerSyncLaneDetail } from "./ExplorerSyncLaneDetail";
import { ExplorerWriteQueueEntryDetail } from "./ExplorerWriteQueueEntryDetail";

afterEach(cleanup);

/** Every row on screen: its label, its text, and its title if it has one. */
function shownRows(view: RenderResult) {
  return Array.from(
    view.container.querySelectorAll(".mini-app-key-value-row"),
    (row) => {
      const [label, value] = row.children;
      const title = value?.getAttribute("title") ?? null;
      const shown = [label?.textContent, value?.textContent];
      return title === null ? shown : [...shown, title];
    },
  );
}

// A minute of its own for each event, so that no two can be mixed up.
const at = (minute: number) => `2026-10-20T12:0${minute}:00.000Z`;
const dateRow = (label: string, when: string) => [
  label,
  formatMiniAppDateTime(when),
  when,
];

const lane: SyncLaneSnapshot = {
  blobStorageKey: "blob-key",
  errorCount: 2,
  key: "blob-upload:slot-1",
  label: "Photo upload",
  lastAction: "failed",
  lastActionAt: at(1),
  lastCompletedAt: null,
  lastError: "HTTP 500",
  lastFailedAt: at(4),
  lastRequestedAt: at(2),
  lastStartedAt: at(3),
  phase: "blob",
  progress: {
    bytesTotal: 4096,
    bytesUploaded: 1024,
    partsCompleted: 1,
    partsTotal: 4,
  },
  registrationIndex: 7,
  requestCount: 1,
  requested: true,
  runAbandoned: false,
  runCount: 3,
  runDurations: { count: 3, lastMs: 42, maxMs: 2_500, totalMs: 3_000 },
  running: false,
  status: "error",
};

function renderLane(tab: string) {
  const view = renderInfoPage(
    <ExplorerSyncLaneDetail
      laneKey={lane.key}
      onOpenBlobDetail={() => undefined}
      snapshot={{
        hasPendingWork: true,
        lanes: [lane],
        pumpActive: false,
        updatedAt: at(5),
      }}
    />,
  );
  fireEvent.click(view.getByRole("tab", { name: tab }));
  return view;
}

test("a lane's General tab names the lane and where it stands", () => {
  expect(shownRows(renderLane(LABELS.syncLanesGeneralHeading))).toEqual([
    [LABELS.syncLanesLabelRow, lane.label, lane.label],
    [LABELS.syncLanesKeyRow, lane.key, lane.key],
    [LABELS.syncLanesPhaseColumn, LABELS.syncLanesBlobPhase],
    [LABELS.syncLanesStatusColumn, LABELS.syncLanesStatusError],
    [LABELS.syncLanesRegistrationRow, "7"],
    [LABELS.syncLanesCountsColumn, "1 request, 3 runs, 2 errors"],
    [LABELS.syncLanesProgressColumn, "1/4 parts · 1.0 KB / 4.0 KB"],
    [LABELS.syncLanesProgressPercentRow, "25%"],
    [LABELS.syncLanesBlobRow, LABELS.syncLanesOpenBlobAction, "blob-key"],
  ]);
});

test("a lane's Timing tab dates each event and times the runs", () => {
  expect(shownRows(renderLane(LABELS.syncLanesTimingHeading))).toEqual([
    [LABELS.syncLanesRequestedRow, LABELS.syncLanesBooleanYes],
    [LABELS.syncLanesRunningRow, LABELS.syncLanesBooleanNo],
    [LABELS.syncLanesLastActionColumn, LABELS.syncLanesLastActionFailed],
    dateRow(LABELS.syncLanesLastActionAtRow, at(1)),
    dateRow(LABELS.syncLanesLastRequestedRow, at(2)),
    dateRow(LABELS.syncLanesLastStartedRow, at(3)),
    [LABELS.syncLanesLastCompletedRow, "-"],
    dateRow(LABELS.syncLanesLastFailedRow, at(4)),
    [LABELS.syncLanesLastRunDurationRow, "42 ms"],
    [LABELS.syncLanesAverageRunDurationRow, "1.0 s"],
    [LABELS.syncLanesMaxRunDurationRow, "2.5 s"],
    [LABELS.syncLanesLastErrorRow, "HTTP 500", "HTTP 500"],
  ]);
});

test("a lane's Progress and Coordinator tabs list their rows", () => {
  expect(shownRows(renderLane(LABELS.syncLanesProgressHeading))).toEqual([
    [LABELS.syncLanesBytesRow, "1.0 KB / 4.0 KB"],
    [LABELS.syncLanesPartsRow, "1 / 4"],
  ]);
  cleanup();
  expect(shownRows(renderLane(LABELS.syncLanesCoordinatorHeading))).toEqual([
    [LABELS.syncLanesPendingWorkRow, LABELS.syncLanesBooleanYes],
    [LABELS.syncLanesPumpActiveRow, LABELS.syncLanesBooleanNo],
    dateRow(LABELS.syncLanesSnapshotUpdatedRow, at(5)),
  ]);
});

test("a queued write lists the entry, then each operation", () => {
  const view = render(
    <ExplorerWriteQueueEntryDetail
      billingBlockedOrganizationId={null}
      containerNamesById={new Map([["folder-1", "Travel"]])}
      isAuthenticated
      item={item({
        containerId: "folder-1",
        createdAt: at(1),
        heldPlace: {
          containerIds: ["folder-1"],
          containerNames: ["Travel"],
          heldPath: "signed-path",
        },
        localId: "local-1",
        name: "Visa",
        namespace: "future-kind",
        objectKind: "unknown",
        operations: [
          operation({
            createdAt: at(3),
            kind: "create",
            lastAttemptedAt: at(4),
            lastError: "HTTP 403",
            refusalCode: "write_access_denied",
            status: "blocked",
            updatedAt: at(5),
          }),
          operation({ createdAt: at(6), kind: "attachment", updatedAt: null }),
        ],
        organizationId: "org-1",
        remoteId: null,
        status: "blocked",
        updatedAt: at(2),
      })}
      online
      organizationNamesById={new Map([["org-1", "Personal"]])}
      snapshot={{
        hasPendingWork: true,
        lanes: [],
        pumpActive: true,
        updatedAt: at(0),
      }}
    />,
  );
  const rows = shownRows(view);

  expect(rows.slice(0, 10)).toEqual([
    [LABELS.writeQueueEntryNameRow, "Visa"],
    [LABELS.writeQueueEntryTypeRow, "future-kind"],
    [LABELS.writeQueueEntryStatusRow, LABELS.writeQueueBlockedStatus],
    [LABELS.writeQueueEntryOrganizationRow, "Personal", "org-1"],
    [LABELS.writeQueueEntryContainerRow, "Travel", "folder-1"],
    [LABELS.writeQueueEntryVerifiedPathRow, "Travel", "signed-path"],
    [LABELS.writeQueueEntryLocalIdRow, "local-1", "local-1"],
    [LABELS.writeQueueEntryRemoteIdRow, "-"],
    dateRow(LABELS.writeQueueEntryCreatedRow, at(1)),
    dateRow(LABELS.writeQueueEntryUpdatedRow, at(2)),
  ]);
  expect(rows.slice(10)).toEqual([
    [LABELS.writeQueueCreateOperation, LABELS.writeQueueBlockedStatus],
    [
      LABELS.writeQueueEntryBlockedReasonRow,
      LABELS.writeQueueRefusalWriteAccessDenied,
    ],
    [LABELS.writeQueueEntryLastErrorRow, "HTTP 403", "HTTP 403"],
    dateRow(LABELS.writeQueueEntryLastAttemptRow, at(4)),
    dateRow(LABELS.writeQueueEntryCreatedRow, at(3)),
    dateRow(LABELS.writeQueueEntryUpdatedRow, at(5)),
    [expect.stringContaining("blob upload"), LABELS.writeQueuePendingStatus],
    dateRow(LABELS.writeQueueEntryCreatedRow, at(6)),
  ]);
});
