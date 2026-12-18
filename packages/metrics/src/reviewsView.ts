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
  return `${formatNumber(summary.totals.runs)} agent reviews across ${summary.repositories.length} repositories through ${formatIsoDate(through)}`;
}

function kpiCard(input: {
  readonly dim: string;
  readonly label: string;
  readonly value: string;
  readonly sub: string;
  readonly badge?: string;
}): string {
  return `<article class="kpi-card"><div class="kpi-head"><span class="kpi-dim">${escapeHtml(input.dim)}</span>${input.badge ?? ""}</div><div class="kpi-label">${escapeHtml(input.label)}</div><div class="kpi-row"><strong class="kpi-val">${escapeHtml(input.value)}</strong></div><div class="kpi-sub">${escapeHtml(input.sub)}</div></article>`;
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

  return [
    '<div class="kpi-grid">',
    kpiCard({
      dim: "Volume",
      label: "Review runs",
      value: formatNumber(totals.runs),
      sub: `${formatNumber(totals.liveRuns)} live · ${formatNumber(totals.backfillRuns)} backfill · ${formatNumber(totals.failed)} failed · ${formatNumber(totals.abandoned)} abandoned`,
      badge: backfillBadge,
    }),
    kpiCard({
      dim: "Findings",
      label: "Blocking rate",
      value: blockPct,
      sub: `${formatNumber(totals.blocking)}/${formatNumber(totals.reviewed)} reviewed runs returned MAJOR or BLOCKER`,
    }),
    kpiCard({
      dim: "Pull requests",
      label: "Matched PRs",
      value: formatNumber(totals.matchedPrs),
      sub: `${summary.repositories.length} public repos · ${formatNumber(totals.carried)} carried heads${costText}`,
    }),
    kpiCard({
      dim: "Freshness",
      label: summary.newestEventAt
        ? `Through ${formatIsoDate(summary.newestEventAt)}`
        : "No events",
      value: formatIsoDate(summary.generatedAt),
      sub: `Generated ${summary.generatedAt.slice(0, 16).replace("T", " ")} UTC · ${covText}`,
    }),
    "</div>",
  ].join("\n");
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
      const totalH = (day.runs / maxRuns) * innerH;
      const blockingH = (day.blocking / maxRuns) * innerH;
      const failH = ((day.failed + day.abandoned) / maxRuns) * innerH;
      const cleanH = Math.max(0, totalH - blockingH - failH);
      const yTop = padTop + innerH - totalH;
      const title = `${day.date}: ${day.runs} runs (${day.reviewed} reviewed, ${day.blocking} blocking, ${day.failed} failed, ${day.abandoned} abandoned)`;
      const parts: string[] = [`<g><title>${escapeHtml(title)}</title>`];
      if (cleanH > 0) {
        parts.push(
          `<rect x="${x.toFixed(1)}" y="${(yTop + failH + blockingH).toFixed(1)}" width="${barW.toFixed(1)}" height="${cleanH.toFixed(1)}" rx="1" fill="var(--accent)"/>`,
        );
      }
      if (blockingH > 0) {
        parts.push(
          `<rect x="${x.toFixed(1)}" y="${(yTop + failH).toFixed(1)}" width="${barW.toFixed(1)}" height="${blockingH.toFixed(1)}" rx="1" fill="var(--bad-2)"/>`,
        );
      }
      if (failH > 0) {
        parts.push(
          `<rect x="${x.toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${failH.toFixed(1)}" rx="1" fill="var(--ink-3)"/>`,
        );
      }
      parts.push("</g>");
      return parts.join("");
    })
    .join("");

  const firstDate = daily[0]?.date ?? "";
  const lastDate = daily.at(-1)?.date ?? "";
  return [
    `<svg viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="Daily review volume from ${escapeHtml(firstDate)} to ${escapeHtml(lastDate)}">`,
    `<line x1="${padLeft}" y1="${padTop + innerH}" x2="${width - padRight}" y2="${padTop + innerH}" stroke="var(--line)" stroke-width="1"/>`,
    `<text x="${padLeft - 6}" y="${padTop + 9}" text-anchor="end" font-size="10" fill="var(--ink-3)">${formatNumber(maxRuns)}</text>`,
    `<text x="${padLeft - 6}" y="${padTop + innerH}" text-anchor="end" font-size="10" fill="var(--ink-3)">0</text>`,
    bars,
    `<text x="${padLeft}" y="${height - 6}" font-size="10" fill="var(--ink-3)">${escapeHtml(formatIsoDate(firstDate))}</text>`,
    `<text x="${width - padRight}" y="${height - 6}" text-anchor="end" font-size="10" fill="var(--ink-3)">${escapeHtml(formatIsoDate(lastDate))}</text>`,
    "</svg>",
  ].join("");
}

function renderGroupsTable(groups: readonly ReviewGroupSummary[]): string {
  if (groups.length === 0) {
    return '<p class="muted">No reviewer groups recorded yet.</p>';
  }
  const rows = groups
    .map((group) => {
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
      return [
        "<tr>",
        `<td><strong>${escapeHtml(group.reviewer)}</strong></td>`,
        `<td>${modelCell}</td>`,
        `<td><code>${escapeHtml(group.effort)}</code></td>`,
        `<td>${formatNumber(group.runs)}${splitBadge}</td>`,
        `<td>${escapeHtml(formatRate(group.blocking, group.reviewed))}</td>`,
        `<td>${formatNumber(group.failed)} / ${formatNumber(group.abandoned)}</td>`,
        `<td><code>${escapeHtml(durText)}</code></td>`,
        `<td><code>${escapeHtml(costText)}</code></td>`,
        "</tr>",
      ].join("");
    })
    .join("\n");

  return [
    '<div class="scroll-box">',
    '<table class="data-table" id="reviews-groups-table">',
    "<thead><tr><th>Reviewer</th><th>Actual model</th><th>Effort</th><th>Runs</th><th>Blocking</th><th>Failed / Abandoned</th><th>Live p50 / p90 / max</th><th>Cost</th></tr></thead>",
    `<tbody>${rows}</tbody>`,
    "</table>",
    "</div>",
  ].join("\n");
}

function renderRoundsTable(buckets: readonly ReviewRoundBucket[]): string {
  if (buckets.length === 0) {
    return '<p class="muted">No GitHub-matched PR rounds recorded yet.</p>';
  }
  const rows = buckets
    .map((bucket) =>
      [
        "<tr>",
        `<td><strong>Round ${bucket.round}</strong></td>`,
        `<td>${formatNumber(bucket.prs)}</td>`,
        `<td>${formatNumber(bucket.runs)}</td>`,
        `<td>${escapeHtml(formatRate(bucket.blockingRuns, bucket.reviewed))}</td>`,
        `<td>${escapeHtml(formatRate(bucket.blockingPrs, bucket.prs))}</td>`,
        "</tr>",
      ].join(""),
    )
    .join("\n");

  return [
    '<div class="scroll-box">',
    '<table class="data-table" id="reviews-rounds-table">',
    "<thead><tr><th>Round</th><th>PRs</th><th>Runs</th><th>Blocking runs</th><th>Blocking PRs</th></tr></thead>",
    `<tbody>${rows}</tbody>`,
    "</table>",
    "</div>",
  ].join("\n");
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
  const rows = prs
    .map((pr) => {
      const carriedText = pr.carried > 0 ? ` (+${pr.carried} carried)` : "";
      const backfill = pr.hasBackfill
        ? ' <span class="badge badge-neutral">backfill</span>'
        : "";
      return [
        "<tr>",
        `<td><a href="${escapeHtml(pr.url)}" rel="noopener noreferrer">${escapeHtml(pr.repo)}#${pr.number}</a>${backfill}</td>`,
        `<td>${stateBadge(pr.state)}</td>`,
        `<td>${pr.rounds} rounds · ${pr.runs} runs${escapeHtml(carriedText)}</td>`,
        `<td>${verdictBadge(pr.finalVerdict)}</td>`,
        `<td><code>${escapeHtml(pr.reviewers.join(", "))}</code></td>`,
        `<td>${escapeHtml(formatIsoDate(pr.lastReviewedAt))}</td>`,
        "</tr>",
      ].join("");
    })
    .join("\n");

  return [
    '<div class="scroll-box scroll-box-tall">',
    '<table class="data-table" id="reviews-recent-prs">',
    "<thead><tr><th>Pull request</th><th>State</th><th>Rounds &amp; runs</th><th>Final verdict</th><th>Reviewers</th><th>Last reviewed</th></tr></thead>",
    `<tbody>${rows}</tbody>`,
    "</table>",
    "</div>",
  ].join("\n");
}

/** Render the static Agent Reviews section when `summary` is supplied. */
export function renderReviewsView(summary: ReviewsSummary | undefined): string {
  if (!summary) return "";
  return [
    '<section class="section-reviews" id="section-reviews">',
    renderKpis(summary),
    '<article class="panel">',
    '<div class="panel-head"><div><h3>Daily review volume</h3><p class="muted">Accent = non-blocking reviewed, coral = MAJOR/BLOCKER, muted = failed or abandoned. Hover bars for exact counts.</p></div></div>',
    renderDailySvg(summary.daily),
    "</article>",
    '<article class="panel">',
    '<div class="panel-head"><div><h3>By reviewer, actual model, and effort</h3><p class="muted">Different reviewers saw different diffs; read blocking rates alongside run counts. Backfill durations are excluded from live latency percentiles.</p></div></div>',
    renderGroupsTable(summary.groups),
    "</article>",
    '<article class="panel">',
    '<div class="panel-head"><div><h3>Blocking rate by PR round</h3><p class="muted">Distinct reviewed head commits ordered chronologically per PR; failed runs and carried heads do not add rounds.</p></div></div>',
    renderRoundsTable(summary.blockingByRound),
    "</article>",
    '<article class="panel">',
    '<div class="panel-head"><div><h3>Failures by reason</h3><p class="muted">Closed failure taxonomy recorded by agent-tool.</p></div></div>',
    renderFailuresList(summary.failuresByReason),
    "</article>",
    '<article class="panel">',
    `<div class="panel-head"><div><h3>Recent reviewed pull requests (${formatNumber(summary.recentPrs.length)})</h3><p class="muted">Public repositories managed by matrix only; no private repos, branch names, or machine IDs.</p></div></div>`,
    renderRecentPrsTable(summary.recentPrs),
    "</article>",
    "</section>",
  ].join("\n");
}
