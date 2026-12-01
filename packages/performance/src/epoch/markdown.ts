import {
  compareSnapshots,
  type EpochComparison,
  type MetricDelta,
} from "./analyze";
import { epochMetricDescriptors } from "./descriptors";
import {
  fmtNum,
  formatMarkdownTable,
  renderLatestBreakdowns,
} from "./markdownBreakdowns";
import type { EpochEntryKind, EpochManifest, EpochSnapshot } from "./schema";

export interface EpochIndexSummary {
  readonly epoch: number;
  readonly title: string;
  readonly startedAt: string;
  readonly entryCount: number;
  readonly baselineRevision: string | null;
  readonly latestRevision: string | null;
  readonly latestId: string | null;
  readonly latestKind: EpochEntryKind | null;
}

function fmtDelta(item: MetricDelta): string {
  if (item.delta === 0) return "0";
  const sign = item.delta > 0 ? "+" : "";
  const pct = item.deltaPct === null ? "" : ` (${sign}${item.deltaPct}%)`;
  return `${sign}${fmtNum(item.delta)}${pct}`;
}

function verdictBadge(verdict: MetricDelta["verdict"]): string {
  switch (verdict) {
    case "improved":
      return "improved";
    case "regressed":
      return "REGRESSED";
    case "changed":
      return "changed";
    case "unchanged":
      return "unchanged";
  }
}

function wrapProse(text: string, width = 78): string[] {
  const words = text.split(/\s+/u).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (current.length === 0) {
      current = word;
    } else if (current.length + 1 + word.length <= width) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current.length > 0) lines.push(current);
  return lines;
}

function wrapBullet(text: string, width = 78): string[] {
  const wrapped = wrapProse(text, width - 2);
  return wrapped.map((line, index) =>
    index === 0 ? `- ${line}` : `  ${line}`,
  );
}

/** Formats a before-vs-after comparison between two epoch snapshots. */
export function formatComparisonMarkdown(comparison: EpochComparison): string {
  const heading =
    comparison.beforeEpoch === comparison.afterEpoch
      ? `# Epoch ${comparison.afterEpoch} Comparison: \`${comparison.beforeId}\` -> \`${comparison.afterId}\``
      : `# Cross-Epoch Comparison: Epoch ${comparison.beforeEpoch} \`${comparison.beforeId}\` -> Epoch ${comparison.afterEpoch} \`${comparison.afterId}\``;
  const lines = [
    heading,
    "",
    ...wrapProse(
      `Revisions: \`${comparison.beforeRevision.slice(0, 9)}\` -> \`${comparison.afterRevision.slice(0, 9)}\`. ` +
        `Improvements: **${comparison.improvements.length}**, ` +
        `Regressions: **${comparison.regressions.length}**, ` +
        `Tradeoffs: **${comparison.tradeoffs.length}**.`,
    ),
    "",
    ...formatMarkdownTable(
      ["Dimension", "Metric", "Before", "After", "Delta", "Verdict"],
      comparison.metrics.map((item) => [
        item.dimension,
        item.label,
        `${fmtNum(item.before)} ${item.unit}`,
        `${fmtNum(item.after)} ${item.unit}`,
        fmtDelta(item),
        verdictBadge(item.verdict),
      ]),
      [false, false, true, true, true, false],
    ),
  ];

  if (comparison.tradeoffs.length > 0) {
    lines.push(
      "",
      "## Tradeoffs Detected",
      "",
      ...formatMarkdownTable(
        [
          "Regressed Dimension",
          "Regression",
          "Improved Alongside",
          "Largest Improvements",
        ],
        comparison.tradeoffs.map((item) => [
          item.regressedDimension,
          item.regressedSummary,
          item.improvedDimensions.join(", "),
          item.improvedSummary,
        ]),
        [false, false, false, false],
      ),
    );
  }
  return `${lines.join("\n")}\n`;
}

function formatMetricCell(
  value: number | null | undefined,
  unit: string,
): string {
  return value === undefined || value === null
    ? "—"
    : `${fmtNum(value)} ${unit}`;
}

function scorecardVerdict(
  item: MetricDelta | undefined,
  sameSnapshot: boolean,
): string {
  if (item) return verdictBadge(item.verdict);
  return sameSnapshot ? "baseline" : "n/a";
}

function renderScorecardRows(
  baseline: EpochSnapshot,
  latest: EpochSnapshot,
): string[][] {
  const sameSnapshot = baseline.id === latest.id;
  const comparison = sameSnapshot ? null : compareSnapshots(baseline, latest);
  const deltaByKey = new Map(
    comparison?.metrics.map((item) => [item.key, item]) ?? [],
  );
  const rows: string[][] = [];
  for (const descriptor of epochMetricDescriptors) {
    const item = deltaByKey.get(descriptor.key);
    const baseVal = item ? item.before : descriptor.pick(baseline);
    const latestVal = item ? item.after : descriptor.pick(latest);
    if (
      (baseVal === undefined || baseVal === null) &&
      (latestVal === undefined || latestVal === null)
    ) {
      continue;
    }
    rows.push([
      descriptor.dimension,
      descriptor.label,
      formatMetricCell(baseVal, descriptor.unit),
      formatMetricCell(latestVal, descriptor.unit),
      item ? fmtDelta(item) : "—",
      scorecardVerdict(item, sameSnapshot),
    ]);
  }
  return rows;
}

function formatAgentAttribution(entry: {
  readonly agent?: string;
  readonly effort?: string;
}): string | undefined {
  if (entry.agent && entry.effort) return `${entry.agent} (${entry.effort})`;
  if (entry.agent) return entry.agent;
  if (entry.effort) return `effort: ${entry.effort}`;
  return undefined;
}

function renderCheckpointRow(
  entry: EpochManifest["entries"][number],
  diff: EpochComparison | null,
  showAgent: boolean,
): string[] {
  const prCell = entry.pr ? `#${entry.pr}` : "—";
  const issuesCell =
    entry.issues.length > 0
      ? entry.issues.map((id) => `#${id}`).join(", ")
      : "—";
  const summaryCell =
    diff === null
      ? "Epoch baseline"
      : `${diff.improvements.length} improved, ${diff.regressions.length} regressed, ${diff.tradeoffs.length} tradeoffs`;
  return [
    `\`${entry.id}\``,
    entry.kind,
    `\`${entry.revision.slice(0, 9)}\``,
    prCell,
    issuesCell,
    ...(showAgent ? [formatAgentAttribution(entry) ?? "—"] : []),
    entry.label,
    summaryCell,
  ];
}

function renderCheckpointLog(
  manifest: EpochManifest,
  snapshots: readonly EpochSnapshot[],
): string[] {
  const byId = new Map(snapshots.map((snap) => [snap.id, snap]));
  const showAgent = manifest.entries.some(
    (entry) => entry.agent !== undefined || entry.effort !== undefined,
  );
  const rows = manifest.entries.map((entry, index) => {
    const current = byId.get(entry.id);
    const prevEntry = index > 0 ? manifest.entries[index - 1] : undefined;
    const prev = prevEntry ? byId.get(prevEntry.id) : undefined;
    const diff = prev && current ? compareSnapshots(prev, current) : null;
    return renderCheckpointRow(entry, diff, showAgent);
  });
  const headers = [
    "Checkpoint",
    "Kind",
    "Revision",
    "PR",
    "Issues",
    ...(showAgent ? ["Agent"] : []),
    "Label",
    "Step Summary",
  ];
  return formatMarkdownTable(
    headers,
    rows,
    headers.map(() => false),
  );
}

function renderStepComparison(
  before: EpochSnapshot,
  after: EpochSnapshot,
): string[] {
  const diff = compareSnapshots(before, after);
  const headingLabel = after.label.replace(/\s*\r?\n\s*/gu, " ").trim();
  const agentText = formatAgentAttribution(after);
  const lines = [
    "",
    `### \`${before.id}\` -> \`${after.id}\``,
    "",
    ...wrapProse(
      `${headingLabel}. Revisions: \`${before.revision.slice(0, 9)}\` -> \`${after.revision.slice(0, 9)}\`. ` +
        `${agentText ? `Agent: ${agentText}. ` : ""}` +
        `Improved: **${diff.improvements.length}**, Regressed: **${diff.regressions.length}**, ` +
        `Tradeoffs: **${diff.tradeoffs.length}**.`,
    ),
  ];
  if (after.notes) lines.push("", ...wrapProse(`Notes: ${after.notes}`));
  const moved = diff.metrics.filter((item) => item.verdict !== "unchanged");
  if (moved.length > 0) {
    lines.push(
      "",
      ...formatMarkdownTable(
        ["Dimension", "Metric", "Before", "After", "Delta", "Verdict"],
        moved.map((item) => [
          item.dimension,
          item.label,
          `${fmtNum(item.before)} ${item.unit}`,
          `${fmtNum(item.after)} ${item.unit}`,
          fmtDelta(item),
          verdictBadge(item.verdict),
        ]),
        [false, false, true, true, true, false],
      ),
    );
  }
  if (diff.tradeoffs.length > 0) {
    lines.push("", "**Tradeoffs:**", "");
    for (const tradeoff of diff.tradeoffs) {
      lines.push(
        ...wrapBullet(
          `**${tradeoff.regressedDimension}** regressed (${tradeoff.regressedSummary}) while ${tradeoff.improvedDimensions.map((dimension) => `**${dimension}**`).join(", ")} improved (${tradeoff.improvedSummary})`,
        ),
      );
    }
  }
  return lines;
}

function renderStepComparisons(snapshots: readonly EpochSnapshot[]): string[] {
  if (snapshots.length < 2) return [];
  const lines = ["", "## Step-by-Step Deltas & Tradeoffs"];
  for (let index = 1; index < snapshots.length; index += 1) {
    const before = snapshots[index - 1];
    const after = snapshots[index];
    if (before && after) lines.push(...renderStepComparison(before, after));
  }
  return lines;
}

/** Generates `packages/performance/results/epoch-<n>/TRENDS.md`. */
export function formatEpochTrendsMarkdown(
  manifest: EpochManifest,
  snapshots: readonly EpochSnapshot[],
): string {
  const baseline = snapshots[0];
  const latest = snapshots.at(-1);
  const lines = [
    `# Performance Epoch ${manifest.epoch}: ${manifest.title}`,
    "",
    ...wrapProse(`${manifest.description} Started ${manifest.startedAt}.`),
    "",
    "## Checkpoints",
    "",
    ...renderCheckpointLog(manifest, snapshots),
  ];
  if (baseline && latest) {
    lines.push(
      "",
      `## Cumulative Scorecard (\`${baseline.id}\` -> \`${latest.id}\`)`,
      "",
      ...formatMarkdownTable(
        ["Dimension", "Metric", "Baseline", "Latest", "Delta", "Verdict"],
        renderScorecardRows(baseline, latest),
        [false, false, true, true, true, false],
      ),
      ...renderStepComparisons(snapshots),
      ...renderLatestBreakdowns(latest),
    );
  }
  return `${lines.join("\n")}\n`;
}

function renderEpochIndexSection(
  summaries: readonly EpochIndexSummary[],
): string[] {
  if (summaries.length <= 1) return [];
  const rows = summaries.map((item) => {
    const revRange =
      item.baselineRevision && item.latestRevision
        ? `\`${item.baselineRevision.slice(0, 9)}\` -> \`${item.latestRevision.slice(0, 9)}\``
        : "—";
    const status = item.latestKind === "final" ? "final" : "active";
    return [
      `[Epoch ${item.epoch}](epoch-${item.epoch}/TRENDS.md)`,
      status,
      String(item.entryCount),
      revRange,
      `[manifest.json](epoch-${item.epoch}/manifest.json)`,
    ];
  });
  return [
    "",
    "## Epochs",
    "",
    ...formatMarkdownTable(
      ["Epoch", "Status", "Checkpoints", "Revisions", "Manifest"],
      rows,
      [false, false, true, false, false],
    ),
  ];
}

/** Generates `packages/performance/results/README.md` for the latest epoch. */
export function formatResultsIndexMarkdown(
  manifest: EpochManifest,
  snapshots: readonly EpochSnapshot[],
  epochSummaries: readonly EpochIndexSummary[] = [],
): string {
  const baseline = snapshots[0];
  const latest = snapshots.at(-1);
  const lines = [
    "# Performance results",
    "",
    `Structured longitudinal performance ledger for Tearleads (**Epoch ${manifest.epoch}**).`,
    "Previous ad-hoc Epoch 1 markdown reports were pruned when Epoch 2 began so every",
    "checkpoint is machine-readable JSON with automated improvement, regression, and",
    "cross-dimension tradeoff analysis.",
    "",
    `- Manifest: [epoch-${manifest.epoch}/manifest.json](epoch-${manifest.epoch}/manifest.json)`,
    `- Full trend & tradeoff report: [epoch-${manifest.epoch}/TRENDS.md](epoch-${manifest.epoch}/TRENDS.md)`,
    "- Raw captures remain private under `.test_files/performance/`.",
    "- One [measurement sweep](../measurement-sweep.md) fills a snapshot.",
    ...renderEpochIndexSection(epochSummaries),
    "",
    "## Commands",
    "",
    "```sh",
    "bun run perf:sweep",
    "bun run perf:epoch record [--epoch <n>] --id <seq-slug> --label '<description>' \\",
    "  --agent '<agent>' --effort '<effort>' \\",
    "  --sweep .test_files/performance/sweep-<run>.json",
    "bun run perf:epoch analyze --from 000-baseline --to <latest-id>",
    "bun run perf:epoch analyze --from-epoch <n> --to-epoch <m>",
    "bun run perf:epoch annotate --id <seq-slug> --pr <number>",
    "bun run perf:epoch render [--epoch <n>]",
    "```",
  ];
  if (baseline && latest) {
    lines.push(
      "",
      `## Epoch ${manifest.epoch} Scorecard (\`${baseline.id}\` -> \`${latest.id}\`)`,
      "",
      `Baseline \`${baseline.revision.slice(0, 9)}\` -> Latest \`${latest.revision.slice(0, 9)}\` ` +
        `(${manifest.entries.length} checkpoint${manifest.entries.length === 1 ? "" : "s"} recorded).`,
      "",
      ...formatMarkdownTable(
        ["Dimension", "Metric", "Baseline", "Latest", "Delta", "Verdict"],
        renderScorecardRows(baseline, latest),
        [false, false, true, true, true, false],
      ),
      "",
      "## Checkpoints",
      "",
      ...renderCheckpointLog(manifest, snapshots),
    );
  }
  return `${lines.join("\n")}\n`;
}
