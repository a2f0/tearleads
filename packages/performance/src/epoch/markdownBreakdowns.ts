import type { EpochSnapshot } from "./schema";

const integers = new Intl.NumberFormat("en-US");

/** A count some snapshots lack, as the tables show one. */
function fmtOptional(value: number | undefined): string {
  return value === undefined ? "n/a" : fmtNum(value);
}

export function fmtNum(value: number): string {
  return Number.isInteger(value)
    ? integers.format(value)
    : value.toLocaleString("en-US", { maximumFractionDigits: 1 });
}

function fmtMaybeNum(value: number | null | undefined): string {
  return value === null || value === undefined ? "—" : fmtNum(value);
}

function escapeCell(text: string): string {
  return text.replaceAll("|", "\\|").replace(/\s*\n\s*/gu, " ");
}

export function formatMarkdownTable(
  header: readonly string[],
  rows: readonly (readonly string[])[],
  numeric: readonly boolean[],
): string[] {
  const align = header.map((_, index) => (numeric[index] ? "---:" : "---"));
  return [
    `| ${header.map(escapeCell).join(" | ")} |`,
    `| ${align.join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(escapeCell).join(" | ")} |`),
  ];
}

function renderBreakdownTable(
  heading: string,
  header: readonly string[],
  rows: readonly (readonly string[])[],
  numeric: readonly boolean[],
): string[] {
  return ["", heading, "", ...formatMarkdownTable(header, rows, numeric)];
}

function renderCanaryBreakdown(latest: EpochSnapshot): string[] {
  if (!latest.canaries) return [];
  return renderBreakdownTable(
    "## Latest Per-Canary Breakdown",
    [
      "Canary",
      "Reqs",
      "Req B",
      "Res B",
      "Redundant B",
      "Head Re-reads",
      "API Stmts",
      "Pure Repeats",
      "Client SQL",
    ],
    latest.canaries.byCanary.map((item) => [
      `\`${item.canary}\``,
      ...[
        item.requests,
        item.requestBytes,
        item.responseBytes,
        item.redundantBytes,
        item.exactHeadRereads,
        item.apiStatements,
        item.apiPureReadRepeats,
        item.clientSqlStatements,
      ].map(fmtMaybeNum),
    ]),
    [false, true, true, true, true, true, true, true, true],
  );
}

function renderScenarioBreakdown(latest: EpochSnapshot): string[] {
  if (!latest.scenarios) return [];
  return renderBreakdownTable(
    "## Latest Multi-Party Scenarios (`bob-and-alice`)",
    [
      "Scenario",
      "Reqs",
      "409s",
      "Req B",
      "Res B",
      "API Stmts",
      "Pure Repeats",
      "Client SQL",
    ],
    latest.scenarios.byScenario.map((item) => [
      `\`${item.scenario}\``,
      ...[
        item.requests,
        item.conflicts,
        item.requestBytes,
        item.responseBytes,
      ].map(fmtNum),
      ...[
        item.apiStatements,
        item.pureReadRepeats,
        item.clientSqlStatements,
      ].map(fmtMaybeNum),
    ]),
    [false, true, true, true, true, true, true, true],
  );
}

function renderProbeBreakdowns(latest: EpochSnapshot): string[] {
  const lines: string[] = [];
  if (latest.reload && latest.reload.length > 0) {
    lines.push(
      ...renderBreakdownTable(
        "## Latest Reload Scaling",
        [
          "Docs",
          "Folders",
          "Reload",
          "Reqs",
          "Settled ms",
          "API Stmts",
          "Client SQL",
          "Response B",
          "PG B",
        ],
        latest.reload.map((row) => [
          fmtNum(row.documents),
          fmtNum(row.folders),
          row.reload,
          ...[
            row.medianRequests,
            row.medianSettledMs,
            row.medianApiStatements,
            row.medianClientStatements,
          ].map(fmtNum),
          fmtOptional(row.medianResponseBytes),
          fmtOptional(row.medianPgBytesReturned),
        ]),
        [true, true, false, true, true, true, true, true, true],
      ),
    );
  }
  if (latest.realtime && latest.realtime.length > 0) {
    lines.push(
      ...renderBreakdownTable(
        "## Latest Realtime Hub Scaling",
        [
          "Folders",
          "Pass",
          "Median ms",
          "CPU ms",
          "PG Stmts",
          "Rows",
          "PG Bytes",
        ],
        latest.realtime.map((row) => [
          fmtNum(row.size),
          row.pass,
          ...[
            row.medianDurationMs,
            row.medianCpuMs,
            row.statements,
            row.rows,
            row.bytesReturned,
          ].map(fmtNum),
        ]),
        [true, false, true, true, true, true, true],
      ),
    );
  }
  return lines;
}

function renderScalingProbeTables(latest: EpochSnapshot): string[] {
  const lines: string[] = [];
  if (latest.rotations && latest.rotations.length > 0) {
    lines.push(
      ...renderBreakdownTable(
        "## Latest Rotation & Revocation Scaling",
        [
          "Phase",
          "Rotations",
          "Depth",
          "Reqs",
          "409s",
          "PG Stmts",
          "PG B",
          "Local SQL",
          "Wall ms",
        ],
        latest.rotations.map((row) => [
          `\`${row.phase}\``,
          ...[
            row.rotations,
            row.depth,
            row.medianRequests,
            row.maxConflicts,
            row.medianPgStatements,
          ].map(fmtNum),
          fmtOptional(row.medianPgBytesReturned),
          fmtNum(row.medianLocalSqlCalls),
          fmtNum(row.medianWallMs),
        ]),
        [false, true, true, true, true, true, true, true, true],
      ),
    );
  }
  if (latest.baselines && latest.baselines.length > 0) {
    lines.push(
      ...renderBreakdownTable(
        "## Latest Rotation Baseline Scaling",
        [
          "Phase",
          "MiB",
          "Race",
          "Mode",
          "Reqs",
          "PG Stmts",
          "Local SQL",
          "Peak RSS MiB",
        ],
        latest.baselines.map((row) => [
          `\`${row.phase}\``,
          fmtNum(row.sizeMiB),
          row.race ? "yes" : "no",
          row.baselineMode ?? "—",
          ...[
            row.medianRequests,
            row.medianPgStatements,
            row.medianLocalSqlCalls,
            row.peakRssDeltaMiB,
          ].map(fmtNum),
        ]),
        [false, true, false, false, true, true, true, true],
      ),
    );
  }
  return lines;
}

function renderHydrationBreakdown(latest: EpochSnapshot): string[] {
  if (!latest.hydration || latest.hydration.length === 0) return [];
  return renderBreakdownTable(
    "## Latest Cold Hydration Scaling",
    [
      "Folders",
      "Docs",
      "Latency ms",
      "Reqs",
      "Serial",
      "Total ms",
      "List ms",
      "Metadata ms",
      "Resp B",
      "PG Stmts",
      "PG B",
      "Local SQL",
    ],
    latest.hydration.map((row) =>
      [
        row.folders,
        row.documents,
        row.latencyMs,
        row.medianRequests,
        row.medianSerialRequests,
        row.medianTotalMs,
        row.medianListMs,
        row.medianMetadataMs,
        row.medianResponseBytes,
        row.medianPgStatements,
        row.medianPgBytesReturned,
        row.medianLocalStatements,
      ].map(fmtNum),
    ),
    Array<boolean>(12).fill(true),
  );
}

/** Renders the latest snapshot's per-canary, scenario, and probe tables. */
export function renderLatestBreakdowns(latest: EpochSnapshot): string[] {
  return [
    ...renderCanaryBreakdown(latest),
    ...renderScenarioBreakdown(latest),
    ...renderProbeBreakdowns(latest),
    ...renderScalingProbeTables(latest),
    ...renderHydrationBreakdown(latest),
  ];
}
