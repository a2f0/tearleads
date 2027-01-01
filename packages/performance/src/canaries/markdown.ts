import {
  escapeMarkdownCell as cell,
  formatRangeDelta as delta,
  formatClientAndPayloadSections,
  formatComparisonDetailTables,
  formatComparisonHeader,
  formatOptionalRangeDelta,
  formatProfileReportIntro,
  formatRange,
  profileIntegers as integers,
  formatMarkdownTable as table,
} from "../profileMarkdown";
import { formatPayloadAuditMarkdown } from "./payloadMarkdown";
import type { CanaryReport } from "./report";
import { type PhaseChange, type PhaseSummary, phaseChanged } from "./summary";

export { formatRange };

function phaseName(phase: { label: string; occurrence: number }): string {
  return phase.occurrence === 0
    ? phase.label
    : `${phase.label} (${phase.occurrence + 1})`;
}

function phaseTables(phases: readonly PhaseSummary[]): string[] {
  const captured = phases.some((phase) => phase.statements !== null);
  const lines = table(
    [
      "Phase",
      "Requests",
      "Request bytes",
      "Response bytes",
      ...(captured ? ["Statements"] : []),
    ],
    phases.map((phase) => [
      cell(phaseName(phase)),
      formatRange(phase.requests),
      formatRange(phase.requestBytes),
      formatRange(phase.responseBytes),
      ...(captured
        ? [phase.statements ? formatRange(phase.statements) : ""]
        : []),
    ]),
  );
  for (const phase of phases) {
    const endpoints = Object.entries(phase.byRequest).sort(
      ([a, left], [b, right]) =>
        right.count.max - left.count.max || (a < b ? -1 : a > b ? 1 : 0),
    );
    if (endpoints.length === 0) continue;
    lines.push("", `### ${phaseName(phase)}`, "");
    lines.push(
      ...table(
        ["Request", "Count", "Request bytes", "Response bytes"],
        endpoints.map(([request, endpoint]) => [
          `\`${cell(request)}\``,
          formatRange(endpoint.count),
          formatRange(endpoint.requestBytes),
          formatRange(endpoint.responseBytes),
        ]),
      ),
    );
  }
  return lines;
}

function ceilingDriftRow(
  canary: string,
  label: string,
  measuredTotal: number,
  ceilingTotal: number,
): string[] | null {
  const headroom = ceilingTotal - measuredTotal;
  if (headroom <= 0) return null;
  const pctUsed =
    ceilingTotal === 0
      ? "100%"
      : `${Math.round((measuredTotal / ceilingTotal) * 100)}%`;
  return [
    cell(canary),
    cell(label),
    integers.format(measuredTotal),
    integers.format(ceilingTotal),
    integers.format(headroom),
    pctUsed,
  ];
}

function ceilingDriftSection(report: CanaryReport): string[] {
  const rows: string[][] = [];
  const seen = new Set<string>();
  for (const run of report.runs) {
    if (run.status !== "passed") continue;
    for (const phase of run.phases) {
      if (!phase.budget) continue;
      const key = `${run.canary}\0${phase.label}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const row = ceilingDriftRow(
        run.canary,
        phase.label,
        phase.budget.measuredTotal,
        phase.budget.ceilingTotal,
      );
      if (row) rows.push(row);
    }
  }
  if (rows.length === 0) return [];
  return [
    "",
    "## Ceiling drift",
    "",
    "Phases whose measured request count is below the ceiling asserted in the canary.",
    "",
    ...table(
      ["Canary", "Phase", "Measured", "Ceiling", "Headroom", "Used"],
      rows,
      [false, false, true, true, true, true],
    ),
  ];
}

function wsHintsSection(report: CanaryReport): string[] {
  const rows: string[][] = [];
  const seen = new Set<string>();
  for (const run of report.runs) {
    if (run.status !== "passed") continue;
    for (const phase of run.phases) {
      if (!phase.ws || phase.ws.total === 0) continue;
      const key = `${run.canary}\0${phase.label}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const types = Object.entries(phase.ws.byType)
        .sort((a, b) => b[1].count - a[1].count)
        .map(([type, stat]) => `\`${type}\`: ${stat.count}`)
        .join(", ");
      rows.push([
        cell(run.canary),
        cell(phase.label),
        integers.format(phase.ws.total),
        integers.format(phase.ws.bytes),
        (phase.total / phase.ws.total).toFixed(1),
        types,
      ]);
    }
  }
  if (rows.length === 0) return [];
  return [
    "",
    "## WebSocket hints",
    "",
    "Delivered server-to-client WebSocket frames per phase and HTTP requests issued per frame.",
    "",
    ...table(
      ["Canary", "Phase", "Frames", "Bytes", "HTTP / frame", "By type"],
      rows,
      [false, false, true, true, true, false],
    ),
  ];
}

/** The baseline an audit saves and an issue reproduces. */
export function formatCanaryReport(report: CanaryReport): string {
  const lines = formatProfileReportIntro(report, {
    title: "Request-volume canaries",
    unitLabel: "canary",
    extraSentence: "A range is the lowest and highest value across samples.",
    nameColumn: "Canary",
    nameCell: (run) => run.canary,
  });
  const canaries = [...new Set(report.summary.map((phase) => phase.canary))];
  for (const canary of canaries) {
    lines.push("", `## ${canary}`, "");
    lines.push(
      ...phaseTables(report.summary.filter((phase) => phase.canary === canary)),
    );
  }
  lines.push(
    ...ceilingDriftSection(report),
    ...wsHintsSection(report),
    ...formatClientAndPayloadSections(
      report.runs,
      (run) => ({
        name: run.canary,
        sample: run.sample,
        status: run.status,
        clientSql: run.clientSql,
        payloadAudit: run.payloadAudit,
      }),
      formatPayloadAuditMarkdown,
    ),
  );
  return `${lines.join("\n")}\n`;
}

/** The phases and endpoints that differ between two reports. */
export function formatComparison(
  changes: readonly PhaseChange[],
  identities: { before: string; after: string },
): string {
  const changed = changes.filter(phaseChanged);
  const lines = formatComparisonHeader(
    "Canary comparison",
    identities,
    changed.length,
    changes.length,
    "phases",
  );
  if (changed.length === 0) return `${lines.join("\n")}\n`;
  const captured = changed.some(
    (change) => change.before?.statements || change.after?.statements,
  );
  lines.push(
    "",
    ...table(
      [
        "Canary",
        "Phase",
        "Requests",
        "Request bytes",
        "Response bytes",
        ...(captured ? ["Statements"] : []),
      ],
      changed.map((change) => [
        change.canary,
        cell(phaseName(change)),
        delta(change.before?.requests, change.after?.requests),
        delta(change.before?.requestBytes, change.after?.requestBytes),
        delta(change.before?.responseBytes, change.after?.responseBytes),
        ...(captured
          ? [
              formatOptionalRangeDelta(
                change.before?.statements,
                change.after?.statements,
                Boolean(change.before && change.after),
              ),
            ]
          : []),
      ]),
      [false, false, true, true, true, true],
    ),
  );
  lines.push(
    ...formatComparisonDetailTables(changed, {
      heading: (change) => `${change.canary}: ${phaseName(change)}`,
      // A phase only one report has is summarized by its row above.
      items: (change) =>
        change.before && change.after ? change.endpoints : null,
      header: ["Request", "Count", "Request bytes", "Response bytes"],
      row: (endpoint) => [
        `\`${cell(endpoint.request)}\``,
        delta(endpoint.before.count, endpoint.after.count),
        delta(endpoint.before.requestBytes, endpoint.after.requestBytes),
        delta(endpoint.before.responseBytes, endpoint.after.responseBytes),
      ],
    }),
  );
  return `${lines.join("\n")}\n`;
}
