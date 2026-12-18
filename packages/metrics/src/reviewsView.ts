/**
 * Pure static HTML + inline SVG renderer for the Agent Reviews tab on
 * metrics.tearleads.com. Zero browser fetches or external assets.
 */

import type {
  ReviewDaySummary,
  ReviewedPrSummary,
  ReviewGroupSummary,
  ReviewRoundBucket,
  ReviewsSummary,
  ReviewVerdict,
} from "./reviewsTypes";
import { escapeHtml, formatIsoDate, formatNumber } from "./web";

function formatRate(numerator: number, denominator: number): string {
  if (denominator === 0) return "n/a";
  const pct = Math.round((numerator / denominator) * 1000) / 10;
  return `${formatNumber(numerator)}/${formatNumber(denominator)} (${pct}%)`;
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  const totalSec = Math.round(ms / 100) / 10;
  if (totalSec < 60) return `${totalSec.toFixed(1)} s`;
  const roundedSec = Math.round(totalSec);
  const mins = Math.floor(roundedSec / 60);
  const secs = roundedSec % 60;
  return `${mins}m${String(secs).padStart(2, "0")}s`;
}

function verdictBadge(verdict: ReviewVerdict | null): string {
  if (!verdict) return '<span class="badge badge-neutral">none</span>';
  const cls =
    verdict === "CLEAN" || verdict === "SUGGESTION" || verdict === "MINOR"
      ? "badge-good"
      : "badge-bad";
  return `<span class="badge ${cls}">${verdict}</span>`;
}

function stateBadge(state: ReviewedPrSummary["state"]): string {
  const cls =
    state === "MERGED"
      ? "badge-good"
      : state === "OPEN"
        ? "badge-neutral"
        : "badge-bad";
  return `<span class="badge ${cls}">${state.toLowerCase()}</span>`;
}

export function reviewsTabLabel(summary: ReviewsSummary): string {
  return `Agent Reviews (${formatNumber(summary.totals.runs)} runs)`;
}

export function reviewsSubtitleClause(summary: ReviewsSummary): string {
  const through = summary.newestEventAt ?? summary.generatedAt;
  return `${formatNumber(summary.totals.runs)} agent review runs across ${summary.repositories.length} repositories through ${formatIsoDate(through)}`;
}

type KpiTuple = readonly [
  dim: string,
  label: string,
  value: string,
  sub: string,
  badge?: string,
];

function kpiCard([dim, label, value, sub, badge = ""]: KpiTuple): string {
  return `<article class="kpi-card"><div class="kpi-head"><span class="kpi-dim">${escapeHtml(dim)}</span>${badge}</div><div class="kpi-label">${escapeHtml(label)}</div><div class="kpi-row"><strong class="kpi-val">${escapeHtml(value)}</strong></div><div class="kpi-sub">${escapeHtml(sub)}</div></article>`;
}

function tableRow(cells: readonly string[]): string {
  return `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`;
}

function renderDataTable(
  id: string,
  headers: readonly string[],
  rows: readonly string[],
  tall = false,
): string {
  const boxClass = tall ? "scroll-box scroll-box-tall" : "scroll-box";
  const headHtml = headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("");
  return `<div class="${boxClass}"><table class="data-table" id="${id}"><thead><tr>${headHtml}</tr></thead><tbody>${rows.join("\n")}</tbody></table></div>`;
}

function renderPanel(title: string, subtitle: string, body: string): string {
  return `<article class="panel"><div class="panel-head"><div><h3>${escapeHtml(title)}</h3><p class="muted">${escapeHtml(subtitle)}</p></div></div>${body}</article>`;
}

function renderKpis(summary: ReviewsSummary): string {
  const { totals, agentToolVersionCoverage: cov } = summary;
  const blockPct =
    totals.reviewed > 0
      ? `${(Math.round((totals.blocking / totals.reviewed) * 1000) / 10).toFixed(1)}%`
      : "n/a";
  const costText =
    totals.totalCostUsd !== null
      ? ` · $${totals.totalCostUsd.toFixed(2)} recorded`
      : "";
  const covText =
    cov.liveRuns > 0
      ? `${formatNumber(cov.liveWithVersion)}/${formatNumber(cov.liveRuns)} live runs tagged with agent-tool version`
      : "No live runs yet (backfill only)";
  const backfillBadge =
    totals.backfillRuns > 0
      ? `<span class="badge badge-neutral">${formatNumber(totals.backfillRuns)} backfill</span>`
      : "";

  const cards: KpiTuple[] = [
    [
      "Volume",
      "Review runs",
      formatNumber(totals.runs),
      `${formatNumber(totals.liveRuns)} live · ${formatNumber(totals.backfillRuns)} backfill · ${formatNumber(totals.failed)} failed · ${formatNumber(totals.abandoned)} abandoned`,
      backfillBadge,
    ],
    [
      "Findings",
      "Blocking rate",
      blockPct,
      `${formatNumber(totals.blocking)}/${formatNumber(totals.reviewed)} reviewed runs returned MAJOR or BLOCKER`,
    ],
    [
      "Pull requests",
      "Matched PRs",
      formatNumber(totals.matchedPrs),
      `${summary.repositories.length} public repos · ${formatNumber(totals.carried)} carried heads${costText}`,
    ],
    [
      "Freshness",
      summary.newestEventAt
        ? `Through ${formatIsoDate(summary.newestEventAt)}`
        : "No events",
      formatIsoDate(summary.generatedAt),
      `Generated ${summary.generatedAt.slice(0, 16).replace("T", " ")} UTC · ${covText}`,
    ],
  ];
  return `<div class="kpi-grid">${cards.map(kpiCard).join("\n")}</div>`;
}

function svgBarSegment(
  x: number,
  y: number,
  w: number,
  h: number,
  fill: string,
): string {
  return h > 0
    ? `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="1" fill="${fill}"/>`
    : "";
}

function renderDailySvg(daily: readonly ReviewDaySummary[]): string {
  if (daily.length === 0) {
    return '<p class="muted">No daily review events recorded yet.</p>';
  }
  const width = 920;
  const height = 180;
  const padLeft = 36;
  const padRight = 12;
  const padTop = 14;
  const padBottom = 26;
  const innerW = width - padLeft - padRight;
  const innerH = height - padTop - padBottom;
  const maxRuns = Math.max(1, ...daily.map((day) => day.runs));
  const step = innerW / daily.length;
  const barW = Math.max(2, Math.min(24, step - 2));

  const bars = daily
    .map((day, idx) => {
      const x = padLeft + idx * step + (step - barW) / 2;
      const nonBlockingReviewed = Math.max(0, day.reviewed - day.blocking);
      const failCount = day.failed + day.abandoned;
      const plottedTotal = nonBlockingReviewed + day.blocking + failCount;
      const totalH = (plottedTotal / maxRuns) * innerH;
      const blockingH = (day.blocking / maxRuns) * innerH;
      const failH = (failCount / maxRuns) * innerH;
      const cleanH = (nonBlockingReviewed / maxRuns) * innerH;
      const yTop = padTop + innerH - totalH;
      const title = `${day.date}: ${day.runs} runs (${day.reviewed} reviewed, ${day.blocking} blocking, ${day.failed} failed, ${day.abandoned} abandoned)`;
      return [
        `<g><title>${escapeHtml(title)}</title>`,
        svgBarSegment(
          x,
          yTop + failH + blockingH,
          barW,
          cleanH,
          "var(--accent)",
        ),
        svgBarSegment(x, yTop + failH, barW, blockingH, "var(--bad-2)"),
        svgBarSegment(x, yTop, barW, failH, "var(--ink-3)"),
        "</g>",
      ].join("");
    })
    .join("");

  const firstDate = daily[0]?.date ?? "";
  const lastDate = daily.at(-1)?.date ?? "";
  const axisY = padTop + innerH;
  const svgParts = [
    `<line x1="${padLeft}" y1="${axisY}" x2="${width - padRight}" y2="${axisY}" stroke="var(--line)" stroke-width="1"/>`,
    `<text x="${padLeft - 6}" y="${padTop + 9}" text-anchor="end" font-size="10" fill="var(--ink-3)">${formatNumber(maxRuns)}</text>`,
    `<text x="${padLeft - 6}" y="${axisY}" text-anchor="end" font-size="10" fill="var(--ink-3)">0</text>`,
    bars,
    `<text x="${padLeft}" y="${height - 6}" font-size="10" fill="var(--ink-3)">${escapeHtml(formatIsoDate(firstDate))}</text>`,
    `<text x="${width - padRight}" y="${height - 6}" text-anchor="end" font-size="10" fill="var(--ink-3)">${escapeHtml(formatIsoDate(lastDate))}</text>`,
  ];
  return `<svg viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="Daily review volume from ${escapeHtml(firstDate)} to ${escapeHtml(lastDate)}">${svgParts.join("")}</svg>`;
}

function renderGroupsTable(groups: readonly ReviewGroupSummary[]): string {
  if (groups.length === 0) {
    return '<p class="muted">No reviewer groups recorded yet.</p>';
  }
  const rows = groups.map((group) => {
    const modelCell = group.model
      ? `<code>${escapeHtml(group.model)}</code>`
      : '<span class="badge badge-neutral">unknown</span>';
    const splitBadge =
      group.backfillRuns > 0
        ? ` <span class="badge badge-neutral">${formatNumber(group.liveRuns)} live / ${formatNumber(group.backfillRuns)} backfill</span>`
        : "";
    const durText =
      group.durationCount > 0
        ? `${formatDuration(group.p50DurationMs)} / ${formatDuration(group.p90DurationMs)} / ${formatDuration(group.maxDurationMs)} (n=${formatNumber(group.durationCount)})`
        : "n/a (live only)";
    const costText =
      group.totalCostUsd !== null ? `$${group.totalCostUsd.toFixed(2)}` : "—";
    return tableRow([
      `<strong>${escapeHtml(group.reviewer)}</strong>`,
      modelCell,
      `<code>${escapeHtml(group.effort)}</code>`,
      `${formatNumber(group.runs)}${splitBadge}`,
      escapeHtml(formatRate(group.blocking, group.reviewed)),
      `${formatNumber(group.failed)} / ${formatNumber(group.abandoned)}`,
      `<code>${escapeHtml(durText)}</code>`,
      `<code>${escapeHtml(costText)}</code>`,
    ]);
  });
  return renderDataTable(
    "reviews-groups-table",
    [
      "Reviewer",
      "Actual model",
      "Effort",
      "Runs",
      "Blocking",
      "Failed / Abandoned",
      "Live p50 / p90 / max",
      "Cost",
    ],
    rows,
  );
}

function renderRoundsTable(buckets: readonly ReviewRoundBucket[]): string {
  if (buckets.length === 0) {
    return '<p class="muted">No GitHub-matched PR rounds recorded yet.</p>';
  }
  const rows = buckets.map((bucket) =>
    tableRow([
      `<strong>Round ${bucket.round}</strong>`,
      formatNumber(bucket.prs),
      formatNumber(bucket.runs),
      escapeHtml(formatRate(bucket.blockingRuns, bucket.reviewed)),
      escapeHtml(formatRate(bucket.blockingPrs, bucket.prs)),
    ]),
  );
  return renderDataTable(
    "reviews-rounds-table",
    ["Round", "PRs", "Runs", "Blocking runs", "Blocking PRs"],
    rows,
  );
}

function renderFailuresList(
  failuresByReason: Readonly<Record<string, number>>,
): string {
  const entries = Object.entries(failuresByReason);
  if (entries.length === 0) {
    return '<p class="muted">No failed review runs recorded.</p>';
  }
  const badges = entries
    .map(
      ([reason, count]) =>
        `<span class="badge badge-bad">${escapeHtml(reason)}: ${formatNumber(count)}</span>`,
    )
    .join(" ");
  return `<div class="pill-list" id="reviews-failures">${badges}</div>`;
}

function renderRecentPrsTable(prs: readonly ReviewedPrSummary[]): string {
  if (prs.length === 0) {
    return '<p class="muted">No matched public pull requests in this report.</p>';
  }
  const rows = prs.map((pr) => {
    const carriedText = pr.carried > 0 ? ` (+${pr.carried} carried)` : "";
    const backfill = pr.hasBackfill
      ? ' <span class="badge badge-neutral">backfill</span>'
      : "";
    return tableRow([
      `<a href="${escapeHtml(pr.url)}" rel="noopener noreferrer">${escapeHtml(pr.repo)}#${pr.number}</a>${backfill}`,
      stateBadge(pr.state),
      `${pr.rounds} rounds · ${pr.runs} runs${escapeHtml(carriedText)}`,
      verdictBadge(pr.finalVerdict),
      `<code>${escapeHtml(pr.reviewers.join(", "))}</code>`,
      escapeHtml(formatIsoDate(pr.lastReviewedAt)),
    ]);
  });
  return renderDataTable(
    "reviews-recent-prs",
    [
      "Pull request",
      "State",
      "Rounds & runs",
      "Final verdict",
      "Reviewers",
      "Last reviewed",
    ],
    rows,
    true,
  );
}

/** Render the static Agent Reviews section when `summary` is supplied. */
export function renderReviewsView(summary: ReviewsSummary | undefined): string {
  if (!summary) return "";
  const sections: ReadonlyArray<readonly [string, string, string]> = [
    [
      "Daily review volume",
      "Accent = non-blocking reviewed, coral = MAJOR/BLOCKER, muted = failed or abandoned. Hover bars for exact counts.",
      renderDailySvg(summary.daily),
    ],
    [
      "By reviewer, actual model, and effort",
      "Different reviewers saw different diffs; read blocking rates alongside run counts. Backfill durations are excluded from live latency percentiles.",
      renderGroupsTable(summary.groups),
    ],
    [
      "Blocking rate by PR round",
      "Distinct reviewed head commits ordered chronologically per PR; failed runs and carried heads do not add rounds.",
      renderRoundsTable(summary.blockingByRound),
    ],
    [
      "Failures by reason",
      "Closed failure taxonomy recorded by agent-tool.",
      renderFailuresList(summary.failuresByReason),
    ],
    [
      `Recent reviewed pull requests (${formatNumber(summary.recentPrs.length)})`,
      "Public repositories managed by matrix only; no private repos, branch names, or machine IDs.",
      renderRecentPrsTable(summary.recentPrs),
    ],
  ];
  const body = [
    renderKpis(summary),
    ...sections.map(([title, sub, html]) => renderPanel(title, sub, html)),
  ].join("\n");
  return `<section class="section-reviews" id="section-reviews">${body}</section>`;
}
