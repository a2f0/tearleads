import type {
  ProfileReportBase,
  ProfileRunBase,
  Range,
  RunCaptureState,
} from "./profileSummary";
import {
  type ClientSqlSummary,
  formatClientSqlMarkdown,
} from "./statements/clientSqlSummary";

export const profileIntegers = new Intl.NumberFormat("en-US");

export function formatRange(range: Range): string {
  return range.min === range.max
    ? profileIntegers.format(range.min)
    : `${profileIntegers.format(range.min)}–${profileIntegers.format(range.max)}`;
}

export function escapeMarkdownCell(text: string): string {
  return text.replaceAll("|", "\\|");
}

/** A Markdown table; `numeric` columns are right-aligned. */
export function formatMarkdownTable(
  header: string[],
  rows: string[][],
  numeric = header.map((_, index) => index > 0),
): string[] {
  const align = header.map((_, index) => (numeric[index] ? "---:" : "---"));
  return [
    `| ${header.join(" | ")} |`,
    `| ${align.join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ];
}

/** A change in the lowest value, beside both ranges when they differ. */
export function formatRangeDelta(
  before: Range | undefined,
  after: Range | undefined,
): string {
  if (!before) return after ? `new: ${formatRange(after)}` : "";
  if (!after) return `${formatRange(before)} → removed`;
  const change = after.min - before.min;
  if (change === 0) {
    return before.max === after.max
      ? formatRange(after)
      : `${formatRange(before)} → ${formatRange(after)}`;
  }
  const sign = change > 0 ? "+" : "";
  return `${formatRange(before)} → ${formatRange(after)} (${sign}${profileIntegers.format(change)})`;
}

/**
 * Compares an optional range only when both sides captured it, avoiding false
 * `new:` / `removed` cells when a metric is absent on one side of a present pair.
 */
export function formatOptionalRangeDelta(
  before: Range | null | undefined,
  after: Range | null | undefined,
  bothPresent: boolean,
): string {
  if (bothPresent)
    return before && after ? formatRangeDelta(before, after) : "";
  return formatRangeDelta(before ?? undefined, after ?? undefined);
}

/** Renders the shared comparison heading and changed-count summary line. */
export function formatComparisonHeader(
  title: string,
  identities: { readonly before: string; readonly after: string },
  changedCount: number,
  totalCount: number,
  unitPlural: string,
): string[] {
  return [
    `# ${title}`,
    "",
    `Before: ${identities.before}. After: ${identities.after}. ` +
      `${changedCount} of ${totalCount} ${unitPlural} changed. ` +
      "Deltas compare the lowest values.",
  ];
}

/** Renders per-item detail tables for entries present on both sides of a diff. */
export function formatComparisonDetailTables<TChange, TDetail>(
  changed: readonly TChange[],
  spec: {
    readonly heading: (change: TChange) => string;
    readonly items: (change: TChange) => readonly TDetail[] | null;
    readonly header: string[];
    readonly row: (detail: TDetail) => string[];
  },
): string[] {
  const lines: string[] = [];
  for (const change of changed) {
    const items = spec.items(change);
    if (!items || items.length === 0) continue;
    lines.push("", `## ${spec.heading(change)}`, "");
    lines.push(...formatMarkdownTable(spec.header, items.map(spec.row)));
  }
  return lines;
}

/** Renders the shared title, provenance line, and per-run overview table. */
export function formatProfileReportIntro<TRun extends ProfileRunBase>(
  report: ProfileReportBase<
    string,
    { readonly samples: number },
    unknown,
    TRun
  >,
  spec: {
    readonly title: string;
    readonly unitLabel: string;
    readonly extraSentence?: string;
    readonly nameColumn: string;
    readonly nameCell: (run: TRun) => string;
  },
): string[] {
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  const suffix = spec.extraSentence ? ` ${spec.extraSentence}` : "";
  return [
    `# ${spec.title}`,
    "",
    `Revision \`${report.revision}\`${report.dirty ? " with uncommitted changes" : ""}, ` +
      `Bun ${report.runtime.bun} on ${report.runtime.cpu ?? report.runtime.arch}, ` +
      `${report.options.samples} sample${report.options.samples === 1 ? "" : "s"} per ${spec.unitLabel}, ` +
      `started ${report.startedAt}. ${report.boundary}.${suffix}`,
    "",
    ...formatMarkdownTable(
      [spec.nameColumn, "Sample", "Status", "Tests", "Wall time"],
      report.runs.map((run) => [
        spec.nameCell(run),
        `${run.sample}`,
        run.status,
        run.tests ? `${run.tests.pass} pass, ${run.tests.fail} fail` : "none",
        seconds(run.wallMs),
      ]),
      [false, true, false, false, true],
    ),
  ];
}

/** Renders Client SQLite and payload audit Markdown sections for passing runs. */
export function formatClientAndPayloadSections<TRun, TPayload>(
  runs: readonly TRun[],
  describe: (run: TRun) => {
    readonly name: string;
    readonly sample: number;
    readonly status: string;
    readonly clientSql: RunCaptureState<ClientSqlSummary> | undefined;
    readonly payloadAudit: RunCaptureState<TPayload> | undefined;
  },
  formatPayloadAudit: (heading: string, summary: TPayload) => string[],
): string[] {
  const clientSqlLines: string[] = [];
  const payloadLines: string[] = [];
  for (const run of runs) {
    const entry = describe(run);
    if (entry.status !== "passed") continue;
    if (entry.clientSql?.status === "captured") {
      clientSqlLines.push(
        ...formatClientSqlMarkdown(
          `Client SQLite: ${entry.name} (#${entry.sample})`,
          entry.clientSql.summary,
        ),
      );
    }
    if (entry.payloadAudit?.status === "captured") {
      payloadLines.push(
        ...formatPayloadAudit(
          `Payload audit: ${entry.name} (#${entry.sample})`,
          entry.payloadAudit.summary,
        ),
      );
    }
  }
  return [...clientSqlLines, ...payloadLines];
}
