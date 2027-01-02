import { expect, test } from "bun:test";
import type {
  DomainSyncSnapshot,
  PendingWriteQueueItem,
  PendingWriteQueueOperation,
  SyncLaneSnapshot,
} from "@tearleads/client-sdk";
import {
  createReport,
  expectRows,
} from "../../../../test/helpers/systemMonitorReport";
import { MAX_REPORT_WRITE_QUEUE_ITEMS } from "./systemMonitorReport";

const LOCAL_ID = "11111111-1111-4111-8111-111111111111";
const REMOTE_ID = "22222222-2222-4222-8222-222222222222";
const CONTAINER_ID = "33333333-3333-4333-8333-333333333333";
const ORGANIZATION_ID = "44444444-4444-4444-8444-444444444444";

function createOperation(
  overrides: Partial<PendingWriteQueueOperation> = {},
): PendingWriteQueueOperation {
  return {
    byteLength: 0,
    category: null,
    count: 1,
    createdAt: null,
    kind: "update",
    lastAttemptedAt: null,
    lastError: null,
    refusalCode: null,
    status: "pending",
    targetContainerId: null,
    updatedAt: null,
    ...overrides,
  };
}

function createWriteItem(
  overrides: Partial<PendingWriteQueueItem> = {},
): PendingWriteQueueItem {
  return {
    category: null,
    containerId: CONTAINER_ID,
    createdAt: "2026-07-17T10:00:00.000Z",
    localId: LOCAL_ID,
    name: "Quarterly Plan",
    namespace: null,
    objectKind: "document",
    operations: [createOperation()],
    organizationId: ORGANIZATION_ID,
    primaryRefusalCode: null,
    remoteId: REMOTE_ID,
    status: "pending",
    updatedAt: "2026-07-17T11:00:00.000Z",
    ...overrides,
  };
}

function createLane(
  overrides: Partial<SyncLaneSnapshot> = {},
): SyncLaneSnapshot {
  return {
    blobStorageKey: null,
    errorCount: 0,
    key: "structural:org-1",
    label: "Structural sync",
    lastAction: "completed",
    lastActionAt: "2026-07-17T12:00:00.000Z",
    lastCompletedAt: "2026-07-17T12:00:00.000Z",
    lastError: null,
    lastFailedAt: null,
    lastRequestedAt: "2026-07-17T11:59:00.000Z",
    lastStartedAt: "2026-07-17T11:59:30.000Z",
    phase: "structural",
    progress: null,
    registrationIndex: 0,
    requestCount: 3,
    requested: false,
    runAbandoned: false,
    runCount: 3,
    runDurations: null,
    running: false,
    status: "complete",
    ...overrides,
  };
}

function createSyncSnapshot(
  overrides: Partial<DomainSyncSnapshot> = {},
): DomainSyncSnapshot {
  return {
    hasPendingWork: false,
    lanes: [],
    pumpActive: false,
    updatedAt: "2026-07-17T12:00:00.000Z",
    ...overrides,
  };
}

const reportWrites = (...items: PendingWriteQueueItem[]) =>
  createReport({ writeQueue: { items, status: "available" } });

const reportLanes = (...lanes: SyncLaneSnapshot[]) =>
  createReport({ syncLanes: createSyncSnapshot({ lanes }) });

test("report omits the queue sections when the caller does not gather them", () => {
  const report = createReport({});

  expect(report).not.toContain("## Write Queue");
  expect(report).not.toContain("## Sync Lanes");
});

test("report serializes write-queue item and operation detail", () => {
  const report = reportWrites(
    createWriteItem({
      status: "error",
      operations: [
        createOperation({
          byteLength: 2048,
          count: 4,
          kind: "attachment",
          lastAttemptedAt: "2026-07-17T11:30:00.000Z",
          lastError: "upload rejected",
          status: "blocked",
        }),
      ],
    }),
  );

  expect(report).toContain("## Write Queue");
  expect(report).toContain(
    "_1 queued object(s), 4 pending write operation(s)._",
  );
  expect(report).toContain(`### document ${LOCAL_ID}`);
  expect(report).not.toContain("Quarterly Plan");
  expectRows(report, {
    Status: "error",
    Category: "-",
    "Primary Refusal": "-",
    "Local ID": LOCAL_ID,
    "Organization ID": ORGANIZATION_ID,
  });
  expect(report).not.toContain("upload rejected");
  expect(report).toContain(
    "| attachment | blocked | - | - | 4 | 2048 | - | - | 2026-07-17T11:30:00.000Z | - | [redacted] |",
  );
});

test("report gives a size only for an attachment", () => {
  const report = reportWrites(
    createWriteItem({
      operations: [createOperation({ count: 2, kind: "update" })],
    }),
  );

  expect(report).toContain("| update | pending | - | - | 2 | - |");
});

test("report identifies unnamed queued objects by opaque id", () => {
  const report = reportWrites(createWriteItem({ name: null }));

  expect(report).toContain(`### document ${LOCAL_ID}`);
});

test("report redacts caller-controlled queue identifiers and namespaces", () => {
  const privateText = "PRIVATE cardiology scan.pdf";
  const report = reportWrites(
    createWriteItem({
      containerId: `${privateText} container`,
      localId: `${privateText}\r\nheading`,
      namespace: `${privateText} namespace`,
      operations: [
        createOperation({ targetContainerId: `${privateText} target` }),
      ],
      organizationId: `${privateText} organization`,
      remoteId: `${privateText} remote`,
    }),
  );

  expect(report).not.toContain(privateText);
  expect(report).toContain("### document [redacted]");
  expectRows(report, {
    Namespace: "[redacted]",
    "Local ID": "[redacted]",
  });
  expect(report).toContain(
    "| update | pending | - | - | 1 | - | - | - | - | [redacted] | - |",
  );
});

test.each(["lastError", "lastTryError"])(
  "report redacts the free text of a queued operation's %s",
  (field) => {
    const report = reportWrites(
      createWriteItem({
        operations: [createOperation({ [field]: "429 | rate limited" })],
      }),
    );

    expect(report).not.toContain("429 | rate limited");
    expect(report).toContain("| [redacted] |");
  },
);

test("report distinguishes an unavailable or unreadable write queue from an empty one", () => {
  const unavailable = createReport({
    writeQueue: { status: "unavailable" },
  });
  expect(unavailable).toContain(
    "_The local database is not ready, so the write queue is unavailable._",
  );

  const failed = createReport({
    writeQueue: { status: "failed" },
  });
  expect(failed).toContain("_The write queue could not be read._");
  expect(failed).not.toContain("not ready");

  const empty = createReport({
    writeQueue: { status: "available", items: [] },
  });
  expect(empty).toContain("_No pending writes._");
});

test("report caps the write queue and says so rather than truncating silently", () => {
  const items = Array.from(
    { length: MAX_REPORT_WRITE_QUEUE_ITEMS + 5 },
    // Unnamed so the heading falls back to the (unique) local id, letting the
    // assertions below tell the surviving items from the dropped ones.
    (_, index) =>
      createWriteItem({
        name: null,
        localId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      }),
  );

  const report = createReport({
    writeQueue: { status: "available", items },
  });

  expect(report).toContain(
    `_Showing the first ${MAX_REPORT_WRITE_QUEUE_ITEMS} of ${items.length} queued objects._`,
  );
  // The first items survive; the ones past the cap are dropped.
  expect(report).toContain("### document 00000000-0000-4000-8000-000000000000");
  expect(report).not.toContain(
    `### document 00000000-0000-4000-8000-${String(MAX_REPORT_WRITE_QUEUE_ITEMS).padStart(12, "0")}`,
  );
});

test("report serializes sync-lane state without free-text diagnostics", () => {
  const report = createReport({
    syncLanes: createSyncSnapshot({
      hasPendingWork: true,
      lanes: [
        createLane({
          blobStorageKey: "PRIVATE cardiology scan.pdf storage key",
          errorCount: 2,
          label: "Upload PRIVATE cardiology scan.pdf",
          lastError: "Attachment upload failed for PRIVATE cardiology scan.pdf",
          lastFailedAt: "2026-07-17T12:01:00.000Z",
          phase: "blob",
          progress: {
            bytesTotal: 100,
            bytesUploaded: 10,
            partsCompleted: 1,
            partsTotal: 4,
          },
          runDurations: { count: 2, lastMs: 120, maxMs: 1_500, totalMs: 1_620 },
          status: "error",
        }),
      ],
    }),
  });

  expect(report).toContain("## Sync Lanes");
  expect(report).toContain("| Pending Work | yes |");
  expect(report).toContain("### blob lane 0");
  expect(report).not.toContain("PRIVATE cardiology scan.pdf");
  expectRows(report, {
    Status: "error",
    "Last Error": "[redacted]",
    "Error Count": "2",
    Progress: "10 / 100 bytes, 1 / 4 parts",
  });
  expect(report).toContain(
    "| Run Durations | last 120 ms, average 810 ms, max 1.5 s, total 1.6 s over 2 timed run(s) |",
  );
  expect(report).toContain("| Blob Storage Key | [redacted] |");
});

test("report names a lane's refusal code but redacts text that only contains one", () => {
  const reportFor = (lastError: string) =>
    reportLanes(createLane({ lastError, status: "error" }));

  expect(reportFor("server_rejected")).toContain(
    "| Last Error | server_rejected |",
  );
  const freeText = reportFor("server_rejected: PRIVATE cardiology scan.pdf");
  expect(freeText).toContain("| Last Error | [redacted] |");
  expect(freeText).not.toContain("PRIVATE");
});

test("report distinguishes unavailable sync lanes from an empty coordinator", () => {
  const unavailable = createReport({
    syncLanes: null,
  });
  expect(unavailable).toContain(
    "_The local database is not ready, so sync lanes are unavailable._",
  );

  const empty = createReport({
    syncLanes: createSyncSnapshot(),
  });
  expect(empty).toContain("_No active sync lanes._");
});

test("report includes Recovery counts and non-PII refusal metadata", () => {
  const report = createReport({
    recovery: {
      status: "available",
      summary: {
        activeOrgItemCount: 4,
        detachedOrgItemCount: 2,
        noticeCount: 3,
        orphanedDocumentCount: 1,
        pendingFolderMoveCount: 1,
        retainedFolderCount: 1,
        totalCount: 6,
      },
    },
    writeQueue: {
      status: "available",
      items: [
        createWriteItem({
          category: "access-lost",
          primaryRefusalCode: "write_access_denied",
          status: "error",
          operations: [
            createOperation({
              category: "access-lost",
              lastError: "PRIVATE secret filename",
              refusalCode: "write_access_denied",
              status: "blocked",
            }),
          ],
        }),
      ],
    },
  });

  expect(report).toContain("## Recovery");
  expectRows(report, {
    "Total Items": "6",
    "Active Organization Items": "4",
    "Detached Organization Items": "2",
    "Orphaned Documents": "1",
    "Retained Folders": "1",
    "Pending Folder Moves": "1",
    "Local Notices": "3",
    Category: "access-lost",
    "Primary Refusal": "write_access_denied",
  });
  expect(report).toContain(
    "| update | blocked | access-lost | write_access_denied |",
  );
  expect(report).not.toContain("PRIVATE secret filename");
});
