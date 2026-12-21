/**
 * Static panels the Agent Reviews tab adds for a schema version 2 summary:
 * the run explorer (filters recount the embedded `runRows` in the browser),
 * the author harness x reviewer matrix, diff-size stratification, token and
 * cache efficiency, retries and turnaround, and the per-repository breakdown.
 */

import { reviewsExplorerHtml } from "./reviewsExplorer";
import { reviewsExplorerDefaults } from "./reviewsExplorerState";
import type {
  CallerReviewerCell,
  DiffBucket,
  DiffSizeBucket,
  ReviewEffort,
  ReviewsSummaryV2,
  UsageTotals,
} from "./reviewsTypes";
import {
  formatDuration,
  formatRate,
  renderDataTable,
  renderPanel,
  tableRow,
} from "./reviewsViewParts";
import { escapeHtml, formatNumber, scriptJson } from "./web";

/** The repository the explorer offers to compare against every other one. */
const HOME_REPO = "a2f0/tearleads";
const EFFORT_ORDER: readonly ReviewEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
const BUCKET_LABELS: Readonly<Record<DiffBucket, string>> = {
  xs: "XS (≤ 5 KiB)",
  s: "S (5–25 KiB)",
  m: "M (25–100 KiB)",
  l: "L (100–300 KiB)",
  xl: "XL (> 300 KiB)",
  unknown: "Unknown size",
};

/** Cache hit ratio = cache reads / (input + cache reads); null without input. */
function cacheHitRatio(usage: UsageTotals): number | null {
  const denominator = usage.inputTokens + usage.cacheReadTokens;
  return denominator > 0 ? usage.cacheReadTokens / denominator : null;
}

function formatRatio(ratio: number | null): string {
  return ratio === null
    ? "n/a"
    : `${(Math.round(ratio * 1000) / 10).toFixed(1)}%`;
}

function plural(count: number, noun: string): string {
  return `${formatNumber(count)} ${noun}${count === 1 ? "" : "s"}`;
}

/** Durations that can run to hours or days: "45.0 s", "2h 20m", "3d 4h". */
function formatSpan(ms: number | null): string {
  if (ms === null || ms < 3_600_000) return formatDuration(ms);
  const totalMinutes = Math.round(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  if (hours < 48)
    return `${hours}h ${String(totalMinutes % 60).padStart(2, "0")}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function option(value: string, label: string): string {
  return `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`;
}

function select(field: string, label: string, options: string[]): string {
  return `<label>${escapeHtml(label)} <select data-rv-filter="${field}" autocomplete="off">${options.join("")}</select></label>`;
}

function repoOptions(repositories: readonly string[]): string[] {
  const home = repositories.indexOf(HOME_REPO);
  const homeOptions =
    home >= 0 && repositories.length > 1
      ? [
          option(String(home), HOME_REPO),
          option(`except:${home}`, `All public repos except ${HOME_REPO}`),
        ]
      : [];
  const others = repositories.flatMap((repo, index) =>
    index === home ? [] : [option(String(index), repo)],
  );
  return [option("all", "All public repos"), ...homeOptions, ...others];
}

function renderExplorer(summary: ReviewsSummaryV2): string {
  const { runRows, repositories } = summary;
  const reviewers = [...new Set(runRows.map((row) => row[2]))].sort();
  const efforts = EFFORT_ORDER.filter((effort) =>
    runRows.some((row) => row[3] === effort),
  );
  const filters = [
    `<fieldset class="filters" id="reviews-filters" hidden>`,
    "<legend>Filter runs</legend>",
    `<div class="filter-bar"><span>Recounted in your browser from ${formatNumber(runRows.length)} embedded runs; with one repository chosen, the table compares it with every public repo.</span>`,
    `<button type="button" data-rv-reset>Reset</button></div>`,
    `<div class="filter-selects">`,
    select("repo", "Repository", repoOptions(repositories)),
    select("reviewer", "Reviewer", [
      option("all", "All reviewers"),
      ...reviewers.map((name) => option(name, name)),
    ]),
    select("effort", "Effort", [
      option("all", "All efforts"),
      ...efforts.map((effort) => option(effort, effort)),
    ]),
    select("source", "Source", [
      option("all", "Live and backfill"),
      option("live", "Live only"),
      option("backfill", "Backfill only"),
    ]),
    "</div></fieldset>",
  ].join("\n");
  const output = reviewsExplorerHtml(
    runRows,
    repositories,
    reviewsExplorerDefaults(),
  );
  return [
    filters,
    `<div id="reviews-explorer-output" data-status="static" aria-live="polite">${output}</div>`,
    `<script type="application/json" id="reviews-data">${scriptJson({ repositories, runRows })}</script>`,
  ].join("\n");
}

function matrixCell(cell: CallerReviewerCell | undefined): string {
  if (!cell) return '<span class="muted">—</span>';
  const rounds =
    cell.medianRounds === null
      ? ""
      : ` · median ${plural(cell.medianRounds, "round")}`;
  return `<strong>${plural(cell.runs, "run")}</strong><br><span class="muted">${escapeHtml(`blocking ${formatRate(cell.blocking, cell.reviewed)} · ${formatNumber(cell.failed)} failed${rounds}`)}</span>`;
}

function renderCallerMatrix(cells: readonly CallerReviewerCell[]): string {
  if (cells.length === 0) {
    return '<p class="muted">No caller and reviewer pairs recorded yet.</p>';
  }
  const callers = [...new Set(cells.map((cell) => cell.requestedBy))].sort();
  const reviewers = [...new Set(cells.map((cell) => cell.reviewer))].sort();
  const rows = callers.map((caller) =>
    tableRow([
      `<strong>${escapeHtml(caller)}</strong>`,
      ...reviewers.map((reviewer) =>
        matrixCell(
          cells.find(
            (cell) => cell.requestedBy === caller && cell.reviewer === reviewer,
          ),
        ),
      ),
    ]),
  );
  return renderDataTable(
    "reviews-caller-matrix",
    ["Requested by", ...reviewers],
    rows,
  );
}

function perKib(value: number | null, prefix: string, digits: number): string {
  return value === null ? "—" : `${prefix}${value.toFixed(digits)}`;
}

function renderDiffSizeBars(buckets: readonly DiffSizeBucket[]): string {
  const [width, rowH, labelW] = [920, 22, 130];
  const maxRuns = Math.max(1, ...buckets.map((bucket) => bucket.runs));
  const scale = (count: number) => (count / maxRuns) * (width - labelW - 60);
  const rows = buckets.map((bucket, index) => {
    const y = index * rowH;
    const title = `${BUCKET_LABELS[bucket.bucket]}: ${bucket.runs} runs, ${bucket.blocking} blocking, ${bucket.failed} failed`;
    return `<g><title>${escapeHtml(title)}</title><text x="0" y="${y + 15}" font-size="11" fill="var(--ink-2)">${escapeHtml(BUCKET_LABELS[bucket.bucket])}</text><rect x="${labelW}" y="${y + 4}" width="${scale(bucket.runs).toFixed(1)}" height="14" rx="2" fill="var(--accent)"/><rect x="${labelW}" y="${y + 4}" width="${scale(bucket.blocking).toFixed(1)}" height="14" rx="2" fill="var(--bad-2)"/><text x="${(labelW + scale(bucket.runs) + 6).toFixed(1)}" y="${y + 15}" font-size="11" fill="var(--ink-3)">${formatNumber(bucket.runs)}</text></g>`;
  });
  const height = buckets.length * rowH;
  return `<svg viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="Review runs by diff size, blocking runs in coral">${rows.join("")}</svg>`;
}

function renderDiffSize(buckets: readonly DiffSizeBucket[]): string {
  const rows = buckets.map((bucket) =>
    tableRow([
      `<strong>${escapeHtml(BUCKET_LABELS[bucket.bucket])}</strong>`,
      formatNumber(bucket.runs),
      escapeHtml(formatRate(bucket.blocking, bucket.reviewed)),
      formatNumber(bucket.failed),
      `<code>${escapeHtml(`${formatDuration(bucket.p50DurationMs)} / ${formatDuration(bucket.p90DurationMs)}`)}</code>`,
      `<code>${escapeHtml(perKib(bucket.msPerKib, "", 1))}</code>`,
      `<code>${escapeHtml(perKib(bucket.usdPerKib, "$", 5))}</code>`,
    ]),
  );
  return [
    renderDiffSizeBars(buckets),
    renderDataTable(
      "reviews-diff-size",
      [
        "Diff size",
        "Runs",
        "Blocking",
        "Failed",
        "p50 / p90",
        "ms per KiB",
        "Cost per KiB",
      ],
      rows,
    ),
  ].join("\n");
}

function usageCells(usage: UsageTotals): string[] {
  return [
    formatNumber(usage.runsWithUsage),
    formatNumber(usage.inputTokens),
    formatNumber(usage.outputTokens),
    formatNumber(usage.cacheReadTokens),
    formatNumber(usage.cacheCreationTokens),
    formatRatio(cacheHitRatio(usage)),
  ].map((text) => `<code>${escapeHtml(text)}</code>`);
}

function renderUsage(summary: ReviewsSummaryV2): string {
  const rows = [
    tableRow([
      "<strong>All runs</strong>",
      "",
      "",
      ...usageCells(summary.totals.usage),
    ]),
    ...summary.groups.map((group) =>
      tableRow([
        `<strong>${escapeHtml(group.reviewer)}</strong>`,
        group.model ? `<code>${escapeHtml(group.model)}</code>` : "—",
        `<code>${escapeHtml(group.effort)}</code>`,
        ...usageCells(group.usage),
      ]),
    ),
  ];
  return renderDataTable(
    "reviews-usage",
    [
      "Reviewer",
      "Actual model",
      "Effort",
      "Runs with usage",
      "Input",
      "Output",
      "Cache read",
      "Cache creation",
      "Cache hit ratio",
    ],
    rows,
  );
}

function renderRetriesAndTurnaround(summary: ReviewsSummaryV2): string {
  const { retryStats: retry, turnaround: turn } = summary;
  const rows: [string, string][] = [
    ["Runs with attempt records", formatNumber(retry.runsWithAttempts)],
    [
      "Runs that needed more than one attempt",
      formatRate(retry.multiAttemptRuns, retry.runsWithAttempts),
    ],
    [
      "Multi-attempt runs that still returned a verdict",
      formatRate(retry.recoveredRuns, retry.multiAttemptRuns),
    ],
    ["Attempts recorded", formatNumber(retry.totalAttempts)],
    ["Merged PRs whose final verdict was not blocking", formatNumber(turn.prs)],
    [
      "First review to last clean review, p50 / p90",
      `${formatSpan(turn.p50FirstReviewToCleanMs)} / ${formatSpan(turn.p90FirstReviewToCleanMs)}`,
    ],
    [
      "Median share of PR lifetime spent in review",
      formatRatio(turn.medianReviewShareOfLifetime),
    ],
  ];
  return renderDataTable(
    "reviews-retries",
    ["Measure", "Value"],
    rows.map(([label, value]) =>
      tableRow([escapeHtml(label), `<code>${escapeHtml(value)}</code>`]),
    ),
  );
}

function renderByRepository(summary: ReviewsSummaryV2): string {
  if (summary.byRepository.length === 0) {
    return '<p class="muted">No repository runs recorded yet.</p>';
  }
  const sorted = [...summary.byRepository].sort(
    (left, right) =>
      right.runs - left.runs ||
      (left.repo < right.repo ? -1 : left.repo > right.repo ? 1 : 0),
  );
  const rows = sorted.map((repo) =>
    tableRow([
      `<strong>${escapeHtml(repo.repo)}</strong>`,
      `${formatNumber(repo.runs)} <span class="muted">(${formatNumber(repo.liveRuns)} live / ${formatNumber(repo.backfillRuns)} backfill)</span>`,
      escapeHtml(formatRate(repo.blocking, repo.reviewed)),
      `${formatNumber(repo.failed)} / ${formatNumber(repo.abandoned)}`,
      formatNumber(repo.prs),
      `<code>${repo.totalCostUsd === null ? "—" : `$${repo.totalCostUsd.toFixed(2)}`}</code>`,
    ]),
  );
  return renderDataTable(
    "reviews-by-repository",
    ["Repository", "Runs", "Blocking", "Failed / Abandoned", "PRs", "Cost"],
    rows,
  );
}

/** Every panel a schema version 2 summary adds, in page order. */
export function renderReviewsV2Panels(summary: ReviewsSummaryV2): string {
  return [
    renderPanel(
      "Explore runs",
      "Filter by repository, reviewer, effort, and live or backfill source; totals, daily volume, and reviewer counts recount for the selection. Non-blocking excludes MAJOR and BLOCKER verdicts.",
      renderExplorer(summary),
    ),
    renderPanel(
      "Author harness × reviewer",
      "Which agent asked for the review against which reviewer ran it; unknown covers runs with no recorded caller, such as backfill. Median rounds is over matched PRs.",
      renderCallerMatrix(summary.callerReviewerMatrix),
    ),
    renderPanel(
      "By diff size",
      "Runs bucketed by reviewed diff size. ms per KiB is the median duration per KiB of finished runs; cost per KiB is total recorded cost over total KiB.",
      renderDiffSize(summary.byDiffSize),
    ),
    renderPanel(
      "Token and cache efficiency",
      "Token usage over finished runs that recorded it. Cache hit ratio = cache read / (input + cache read).",
      renderUsage(summary),
    ),
    renderPanel(
      "Retries and turnaround",
      "Retries count attempts within one run. Turnaround covers merged PRs whose final verdict was not blocking.",
      renderRetriesAndTurnaround(summary),
    ),
    renderPanel(
      "By repository",
      "Public repositories in this report, most runs first.",
      renderByRepository(summary),
    ),
  ].join("\n");
}
