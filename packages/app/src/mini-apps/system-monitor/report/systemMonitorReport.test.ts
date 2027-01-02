import { expect, test } from "bun:test";
import {
  CAPTURED_AT,
  createLogReport,
  createReport,
  expectCopiedLines,
  expectRows,
  linesFrom,
  REPORT_STATUS,
  wholeLines,
} from "../../../../test/helpers/systemMonitorReport";
import { MAX_REPORT_LOG_ENTRIES } from "./systemMonitorReport";

test("report includes every section a support ticket needs", () => {
  const report = createReport({
    environment: [
      { label: "Browser", value: "Chrome 141.0.0.0" },
      { label: "OS", value: "macOS 15.5" },
    ],
  });

  for (const heading of [
    "# System Monitor Report",
    `_Captured ${CAPTURED_AT}_`,
    "## Environment",
    "## Status",
    "## Logs",
  ]) {
    expect(report).toContain(heading);
  }
  expectRows(report, {
    Browser: "Chrome 141.0.0.0",
    OS: "macOS 15.5",
    "SQLite Worker": "ready",
    "Web Socket": "connected",
  });
});

test("report shows a row or section only for what the device has", () => {
  const plain = createReport();
  for (const absent of ["Transparency", "Peer User ID", "## Feature Flags"]) {
    expect(plain).not.toContain(absent);
  }
  expectRows(
    createReport({
      featureFlags: [{ label: "Built-in system containers", value: "Enabled" }],
      status: {
        ...REPORT_STATUS,
        peerUserId: "peer-9",
        transparency: "degraded (1 log)",
      },
    }),
    {
      "Built-in system containers": "Enabled",
      "Peer User ID": "peer-9",
      Transparency: "degraded (1 log)",
    },
  );
});

test("copied telemetry logs retain subsecond precision", () => {
  const report = createLogReport([
    {
      message: "WebSocket: connected containers=3 generation=1",
      timestamp: new Date(2026, 0, 2, 3, 4, 5, 6).getTime(),
    },
  ]);

  expect(report).toMatch(
    /\[\d{2}:\d{2}:\d{2}\.006\] WebSocket: connected containers=3 generation=1/u,
  );
});

test("copied activity logs accept only the fixed diagnostics vocabulary", () => {
  expectCopiedLines(wholeLines("Activity: explorer.move-to-trash"), [
    "Activity: explorer.private document name",
    "Activity: explorer.move-to-trash.private document name",
  ]);
});

test("report copies only the event count, never caller-controlled labels", () => {
  const report = createReport({
    status: {
      ...REPORT_STATUS,
      events: [
        { id: "1", label: "PRIVATE cardiology scan.pdf" },
        { id: "2", label: "document_update_created" },
      ],
    },
  });

  expectRows(report, { Events: "2 events" });
  expect(report).not.toContain("PRIVATE cardiology scan.pdf");
  expect(report).not.toContain("document_update_created");
});

test("a pipe or a newline in a value cannot break its table row", () => {
  // A user agent with "|" would otherwise split the row into extra columns,
  // and a newline would end it early.
  expectRows(
    createReport({
      environment: [
        { label: "User Agent", value: "Weird/1.0 (a|b)" },
        { label: "Note", value: "line one\nline two" },
      ],
    }),
    { Note: "line one line two", "User Agent": "Weird/1.0 (a\\|b)" },
  );
});

test("report retains only anchored content-free telemetry", () => {
  const priming = "document priming candidates=4 roots=1 primed=3 unroutable=1";
  const purchase =
    "billing purchase stage=failed code=store-problem native=asd:509 userCancelled=false";
  expectCopiedLines(
    [
      {
        level: "error",
        message: `PRIVATE prefix: ${priming}`,
        shown: `ERROR: ${priming}`,
      },
      ...linesFrom(
        "Container contents",
        "stale root recovery status=reassigned candidates=1",
        "stale root recovery status=already-adopted candidates=1",
        "stale root recovery status=ambiguous candidates=2",
        "stale root recovery status=context-changed candidates=1 occurrences=2",
        "stale root recovery status=unsupported candidates=1",
      ),
      ...linesFrom(
        "Documents",
        "remote revalidation scheduled reason=startup",
        "remote revalidation result=applied incomingUpdates=2 attachmentSlots=1",
        "remote revalidation result=unavailable",
      ),
      ...wholeLines("WebSocket: connected containers=3 generation=1"),
      {
        level: "error",
        message: `Billing: ${purchase}`,
        shown: `ERROR: ${purchase}`,
      },
    ],
    [
      "PRIVATE cardiology scan.pdf",
      `PRIVATE${priming}`,
      `Container contents: ${priming} title=PRIVATE cardiology scan.pdf`,
      "Documents: remote revalidation scheduled reason=reconnect PRIVATE cardiology scan.pdf",
      `Billing: ${purchase} PRIVATE cardiology scan.pdf`,
    ],
  );
});

test("report retains document sync trace lines and drops decorated ones", () => {
  const document = "document=71ed8e12-fd1d-41fe-9c75-6c3a45b653e3";
  expectCopiedLines(
    [
      ...linesFrom(
        "Documents",
        `document sync stale bundle ${document} epoch=1 pending=3`,
        `document sync heal planned ${document} fromEpoch=1 toEpoch=2 updates=3 segments=1`,
        `document sync heal blocked ${document} reason=snapshot-unavailable`,
        `document sync submit failed ${document} status=409 code=document_sync_state_stale action=retry`,
        `document sync projection failed ${document} status=none code=document_projection_container_conflict`,
        `document sync healed ${document} epoch=2 accepted=4`,
      ),
      ...linesFrom(
        "Container contents",
        `document sync stale read ${document} epoch=1`,
      ),
    ],
    [
      // A trace-shaped line with free-form decoration must still fail closed.
      `Documents: document sync healed ${document} epoch=2 accepted=4 title=PRIVATE cardiology scan.pdf`,
      // Smuggled tokens inside the enumerated slots must fail closed too —
      // the pattern enumerates the emitted vocabulary rather than accepting
      // anything token-shaped.
      `Documents: document sync submit failed ${document} status=409 code=private_patient_field action=stop`,
    ],
  );
});

test("report retains content-free identity transition phases", () => {
  const transition = "identity transition generation=7 kind=switch";
  expectCopiedLines(
    linesFrom(
      "Identity",
      `${transition} phase=database-wait-started`,
      `${transition} result=failed rollback=succeeded`,
    ),
    [
      `Identity: ${transition} phase=database-ready fingerprint=PRIVATE`,
      `Identity: ${transition} phase=private-customer-state`,
    ],
  );
});

const primingLines = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    message: `Container contents: document priming candidates=${index} roots=1 primed=1 unroutable=0`,
  }));

test("report caps content-free telemetry after filtering", () => {
  const count = MAX_REPORT_LOG_ENTRIES + 50;
  const report = createLogReport([
    { message: "PRIVATE cardiology scan.pdf" },
    ...primingLines(count),
  ]);

  expect(report).toContain(
    `_Showing the last ${MAX_REPORT_LOG_ENTRIES} of ${count} content-free telemetry entries._`,
  );
  // The newest entries survive; the oldest are the ones dropped.
  expect(report).toContain(`document priming candidates=${count - 1} roots=1`);
  expect(report).not.toContain("document priming candidates=0 roots=1");
  expect(report).not.toContain("PRIVATE");
});

test("report leaves uncapped content-free telemetry unannotated", () => {
  const report = createLogReport(primingLines(2));

  expect(report).not.toContain("Showing the last");
  expect(report).toContain("```text");
});

test("report states when no content-free telemetry is available", () => {
  const empty = createReport();
  expect(empty).toContain("_No content-free telemetry entries._");
  expect(empty).not.toContain("```text");

  const omitted = ["PRIVATE before\n```\ncardiology scan.pdf"];
  expectCopiedLines([], omitted);
  expect(
    createLogReport(omitted.map((message) => ({ message }))),
  ).not.toContain("```text");
});
