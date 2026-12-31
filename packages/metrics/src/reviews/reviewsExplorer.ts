/**
 * Pure functions behind the Agent Reviews tab's run explorer: filter the
 * summary's compact `runRows` by repository, reviewer, effort, and live or
 * backfill source, then recount totals, daily volume, and per reviewer and
 * effort counts. The build renders the unfiltered view with these functions,
 * and `clientScript.ts` embeds them by source so the browser redraws with the
 * same code. Each function may use only its parameters, built-ins, and other
 * functions in this module. Run rows hold only validated enum values, dates,
 * numbers, and `owner/name` slugs, so the markup needs no escaping beyond
 * `reviewsHtmlText`.
 */

/** `"all"` disables a filter; `repo` is `"all"`, `"<index>"`, or `"except:<index>"`. */
export interface ReviewsExplorerFilters {
  readonly repo: string;
  readonly reviewer: string;
  readonly effort: string;
  readonly source: string;
}

/** Structural copy of `ReviewRunRow` so this module stays import-free. */
export type ReviewsExplorerRow = readonly [
  date: string,
  repoIndex: number,
  reviewer: string,
  effort: string,
  source: string,
  status: string,
  durationMs: number | null,
  requestedBy: string,
  diffBucket: string,
];

type ReviewRunCountKey =
  | "runs"
  | "live"
  | "backfill"
  | "reviewed"
  | "blocking"
  | "failed"
  | "abandoned"
  | "inProgress";

/** Run counts (exclusive statuses) plus nearest-rank duration percentiles. */
export type ReviewRunTally = { readonly [key in ReviewRunCountKey]: number } & {
  readonly p50DurationMs: number | null;
  readonly p90DurationMs: number | null;
};

export interface ReviewDayTally {
  readonly date: string;
  readonly runs: number;
  readonly reviewed: number;
  readonly blocking: number;
  readonly failedOrAbandoned: number;
  readonly inProgress: number;
}

export function reviewsHtmlText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function reviewRunRowMatches(
  row: ReviewsExplorerRow,
  filters: ReviewsExplorerFilters,
): boolean {
  const repoIndex = String(row[1]);
  const repoOk = filters.repo.startsWith("except:")
    ? repoIndex !== filters.repo.slice(7)
    : filters.repo === "all" || repoIndex === filters.repo;
  const pick = (filter: string, value: string) =>
    filter === "all" || filter === value;
  return (
    repoOk &&
    pick(filters.reviewer, row[2]) &&
    pick(filters.effort, row[3]) &&
    pick(filters.source, row[4])
  );
}

export function filterReviewRunRows(
  rows: readonly ReviewsExplorerRow[],
  filters: ReviewsExplorerFilters,
): ReviewsExplorerRow[] {
  return rows.filter((row) => reviewRunRowMatches(row, filters));
}

/** Nearest-rank percentile (rank = ceil(p/100 * n)) of ascending `sorted`. */
export function reviewsNearestRank(
  sorted: readonly number[],
  percent: number,
): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil((percent / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] ?? null;
}

export function tallyReviewRunRows(
  rows: readonly ReviewsExplorerRow[],
): ReviewRunTally {
  const count = (index: number, value: string) =>
    rows.filter((row) => row[index] === value).length;
  const durations = rows
    .map((row) => row[6])
    .filter((ms): ms is number => ms !== null)
    .sort((left, right) => left - right);
  return {
    runs: rows.length,
    live: count(4, "live"),
    backfill: count(4, "backfill"),
    reviewed: count(5, "reviewed"),
    blocking: count(5, "blocking"),
    failed: count(5, "failed"),
    abandoned: count(5, "abandoned"),
    inProgress: count(5, "inProgress"),
    p50DurationMs: reviewsNearestRank(durations, 50),
    p90DurationMs: reviewsNearestRank(durations, 90),
  };
}

/** Per-day counts in ascending date order; `reviewed` excludes blocking runs. */
export function dailyReviewRunTallies(
  rows: readonly ReviewsExplorerRow[],
): ReviewDayTally[] {
  const byDate = new Map<string, ReviewDayTally>();
  for (const row of rows) {
    const day = byDate.get(row[0]) ?? {
      date: row[0],
      runs: 0,
      reviewed: 0,
      blocking: 0,
      failedOrAbandoned: 0,
      inProgress: 0,
    };
    byDate.set(row[0], {
      date: day.date,
      runs: day.runs + 1,
      reviewed: day.reviewed + (row[5] === "reviewed" ? 1 : 0),
      blocking: day.blocking + (row[5] === "blocking" ? 1 : 0),
      failedOrAbandoned:
        day.failedOrAbandoned +
        (row[5] === "failed" || row[5] === "abandoned" ? 1 : 0),
      inProgress: day.inProgress + (row[5] === "inProgress" ? 1 : 0),
    });
  }
  return [...byDate.values()].sort((left, right) =>
    left.date < right.date ? -1 : left.date > right.date ? 1 : 0,
  );
}

/** Tallies per reviewer and effort, most runs first, then by name. */
export function reviewerEffortTallies(
  rows: readonly ReviewsExplorerRow[],
): { readonly key: string; readonly tally: ReviewRunTally }[] {
  const groups = new Map<string, ReviewsExplorerRow[]>();
  for (const row of rows) {
    const key = `${row[2]} · ${row[3]}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.entries()]
    .map(([key, group]) => ({ key, tally: tallyReviewRunRows(group) }))
    .sort(
      (left, right) =>
        right.tally.runs - left.tally.runs ||
        (left.key < right.key ? -1 : left.key > right.key ? 1 : 0),
    );
}

export function formatReviewDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  const totalSec = Math.round(ms / 100) / 10;
  if (totalSec < 60) return `${totalSec.toFixed(1)} s`;
  const roundedSec = Math.round(totalSec);
  return `${Math.floor(roundedSec / 60)}m${String(roundedSec % 60).padStart(2, "0")}s`;
}

/** "3/12 (25%)", or "n/a" with no reviewed runs; blocking over finished verdicts. */
export function reviewsBlockingRate(tally: ReviewRunTally): string {
  const verdicts = tally.reviewed + tally.blocking;
  if (verdicts === 0) return "n/a";
  const pct = Math.round((tally.blocking / verdicts) * 1000) / 10;
  return `${tally.blocking}/${verdicts} (${pct}%)`;
}

export function reviewsScopeLabel(
  repo: string,
  repositories: readonly string[],
): string {
  if (repo === "all") return "All public repos";
  if (repo.startsWith("except:")) {
    return `All public repos except ${repositories[Number(repo.slice(7))] ?? "?"}`;
  }
  return repositories[Number(repo)] ?? "Unknown repo";
}

/** Stacked daily bars: accent non-blocking, coral blocking, muted failed or abandoned, faint in progress. */
export function reviewsDailySvg(days: readonly ReviewDayTally[]): string {
  if (days.length === 0) return '<p class="muted">No runs on any day.</p>';
  const [width, height, padLeft, padTop, padBottom] = [920, 160, 36, 12, 24];
  const innerW = width - padLeft - 12;
  const innerH = height - padTop - padBottom;
  const maxRuns = Math.max(1, ...days.map((day) => day.runs));
  const step = innerW / days.length;
  const barW = Math.max(2, Math.min(24, step - 2));
  const rect = (x: number, y: number, h: number, fill: string) =>
    h > 0
      ? `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="1" fill="${fill}"/>`
      : "";
  const bars = days.map((day, index) => {
    const x = padLeft + index * step + (step - barW) / 2;
    const scale = (count: number) => (count / maxRuns) * innerH;
    const waitH = scale(day.inProgress);
    const failH = scale(day.failedOrAbandoned);
    const blockH = scale(day.blocking);
    const cleanH = scale(day.reviewed);
    const top = padTop + innerH - waitH - failH - blockH - cleanH;
    const title = `${day.date}: ${day.runs} runs (${day.reviewed} non-blocking, ${day.blocking} blocking, ${day.failedOrAbandoned} failed or abandoned, ${day.inProgress} in progress)`;
    return `<g><title>${title}</title>${rect(x, top + waitH + failH + blockH, cleanH, "var(--accent)")}${rect(x, top + waitH + failH, blockH, "var(--bad-2)")}${rect(x, top + waitH, failH, "var(--ink-3)")}${rect(x, top, waitH, "var(--line)")}</g>`;
  });
  const axisY = padTop + innerH;
  const first = days[0]?.date ?? "";
  const last = days.at(-1)?.date ?? "";
  return `<svg viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="Daily review runs from ${first} to ${last}"><line x1="${padLeft}" y1="${axisY}" x2="${width - 12}" y2="${axisY}" stroke="var(--line)" stroke-width="1"/><text x="${padLeft - 6}" y="${padTop + 9}" text-anchor="end" font-size="10" fill="var(--ink-3)">${maxRuns}</text><text x="${padLeft - 6}" y="${axisY}" text-anchor="end" font-size="10" fill="var(--ink-3)">0</text>${bars.join("")}<text x="${padLeft}" y="${height - 6}" font-size="10" fill="var(--ink-3)">${first}</text><text x="${width - 12}" y="${height - 6}" text-anchor="end" font-size="10" fill="var(--ink-3)">${last}</text></svg>`;
}

export function reviewsTallyCells(tally: ReviewRunTally): string[] {
  return [
    String(tally.runs),
    `${tally.live} / ${tally.backfill}`,
    String(tally.reviewed),
    reviewsBlockingRate(tally),
    `${tally.failed} / ${tally.abandoned}`,
    String(tally.inProgress),
    `${formatReviewDuration(tally.p50DurationMs)} / ${formatReviewDuration(tally.p90DurationMs)}`,
  ];
}

export function reviewsTallyTable(
  id: string,
  firstHeader: string,
  rows: readonly { readonly key: string; readonly tally: ReviewRunTally }[],
): string {
  const headers = [
    firstHeader,
    "Runs",
    "Live / backfill",
    "Non-blocking",
    "Blocking",
    "Failed / abandoned",
    "In progress",
    "p50 / p90",
  ];
  const head = headers.map((header) => `<th>${header}</th>`).join("");
  const body = rows
    .map(
      ({ key, tally }) =>
        `<tr><td><strong>${reviewsHtmlText(key)}</strong></td>${reviewsTallyCells(
          tally,
        )
          .map((cell) => `<td>${cell}</td>`)
          .join("")}</tr>`,
    )
    .join("");
  return `<div class="scroll-box"><table class="data-table" id="${id}"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

/** The explorer's result markup for `filters`, compared with every repo when one is chosen. */
export function reviewsExplorerHtml(
  rows: readonly ReviewsExplorerRow[],
  repositories: readonly string[],
  filters: ReviewsExplorerFilters,
): string {
  const matched = filterReviewRunRows(rows, filters);
  const summary = `<p class="muted" id="reviews-explorer-count">${matched.length} of ${rows.length} runs match.</p>`;
  if (matched.length === 0) {
    return `${summary}<p class="muted">No runs match these filters.</p>`;
  }
  const scopes = [
    {
      key: reviewsScopeLabel(filters.repo, repositories),
      tally: tallyReviewRunRows(matched),
    },
  ];
  if (filters.repo !== "all") {
    const everyRepo = filterReviewRunRows(rows, { ...filters, repo: "all" });
    scopes.push({
      key: "All public repos",
      tally: tallyReviewRunRows(everyRepo),
    });
  }
  return [
    summary,
    reviewsTallyTable("reviews-explorer-compare", "Scope", scopes),
    reviewsDailySvg(dailyReviewRunTallies(matched)),
    reviewsTallyTable(
      "reviews-explorer-groups",
      "Reviewer · effort",
      reviewerEffortTallies(matched),
    ),
  ].join("\n");
}
