import { expect } from "bun:test";
import { formatSystemMonitorReport } from "../../src/mini-apps/system-monitor/report/systemMonitorReport";
import type { PaneLogEntry } from "../../src/shell/pane/log/PaneLog";
import type { SystemStatusSnapshot } from "../../src/shell/pane/status/useSystemStatusSnapshot";

export const CAPTURED_AT = "2026-07-17T14:32:11.000Z";

export const REPORT_STATUS: SystemStatusSnapshot = {
  events: [],
  id: "db-1",
  network: "online",
  peerUserId: null,
  publicKey: "fp-abc",
  session: "tok123...",
  sqliteWorker: "ready",
  userId: "user-1",
  ws: "connected",
};

/** A report of a healthy, quiet device, with what a test adds to it. */
export function createReport(
  sections: Partial<Parameters<typeof formatSystemMonitorReport>[0]> = {},
): string {
  return formatSystemMonitorReport({
    capturedAt: CAPTURED_AT,
    environment: [],
    logEntries: [],
    status: REPORT_STATUS,
    ...sections,
  });
}

type LoggedLine = Partial<PaneLogEntry> & Pick<PaneLogEntry, "message">;

/** A line that the report copies, and how the report shows it. */
type CopiedLine = LoggedLine & { readonly shown: string };

export function createLogReport(lines: ReadonlyArray<LoggedLine>): string {
  return createReport({
    logEntries: lines.map(({ level = "info", message, timestamp = 0 }, id) => ({
      id: String(id),
      level,
      message,
      timestamp,
    })),
  });
}

/** Lines that `source` logged. The report leaves their source out. */
export function linesFrom(
  source: string,
  ...lines: ReadonlyArray<string>
): CopiedLine[] {
  return lines.map((line) => ({ message: `${source}: ${line}`, shown: line }));
}

/** Lines that the report shows exactly as they were logged. */
export function wholeLines(...lines: ReadonlyArray<string>): CopiedLine[] {
  return lines.map((line) => ({ message: line, shown: line }));
}

/**
 * Logs both kinds of line and checks that the report shows the copied ones and
 * nothing of the others, except how many there were.
 */
export function expectCopiedLines(
  copied: ReadonlyArray<CopiedLine>,
  omitted: ReadonlyArray<string>,
): void {
  const report = createLogReport([
    ...copied,
    ...omitted.map((message) => ({ message })),
  ]);
  const shown = [...report.matchAll(/^\[[\d:.]+\] (.*)$/gmu)];
  expect(shown.map(([, line]) => line)).toEqual(
    copied.map((line) => line.shown),
  );
  expect(report).toContain(
    `_Omitted ${omitted.length} free-form log ${omitted.length === 1 ? "entry" : "entries"} to protect decrypted customer data._`,
  );
  expect(report).toBe(
    createLogReport([...copied, ...omitted.map(() => ({ message: "other" }))]),
  );
}

/** Checks for the rows that a table of the report has to have. */
export function expectRows(
  report: string,
  rows: Readonly<Record<string, string>>,
): void {
  for (const [label, value] of Object.entries(rows)) {
    expect(report).toContain(`| ${label} | ${value} |`);
  }
}
