/**
 * Pure static HTML + inline SVG renderer for the CI & Delivery tab (`#ci`) on
 * metrics.tearleads.com. Zero browser fetches or external assets.
 */

import type { UnifiedMilestone } from "../milestones";
import {
  formatRate,
  formatRatioPct,
  formatSpan,
  type KpiTuple,
  renderDataTable,
  renderKpiCard,
  renderMetricBars,
  renderPanel,
  renderTwoColPanel,
  tableRow,
} from "../reviews/reviewsViewParts";
import { renderCodebaseDualSvg, renderCodebaseSeriesKey } from "../svgCharts";
import { escapeHtml, formatIsoDate, formatNumber } from "../web";
import type {
  CiBucketStats,
  CiLaneShare,
  CiStreak,
  CiTimingsSummary,
  CiWorkflowSummary,
  DeliverySummary,
} from "./ciDeliveryTypes";
import { deliveryKpiCards, renderDeliveryPanels } from "./deliveryView";

export function pickPrimaryWorkflow(
  ci: CiTimingsSummary,
): CiWorkflowSummary | undefined {
  return (
    ci.workflows.find((wf) => wf.workflow === "ci.yml") ??
    ci.workflows.find((wf) => wf.totals.runs > 0) ??
    ci.workflows[0]
  );
}

function collectStreaks(
  ci: CiTimingsSummary,
): ReadonlyArray<{ readonly workflow: string; readonly streak: CiStreak }> {
  return ci.workflows.flatMap((wf) =>
    wf.streaks.map((streak) => ({ workflow: wf.workflow, streak })),
  );
}

function totalCiRuns(ci: CiTimingsSummary): number {
  return ci.workflows.reduce((sum, wf) => sum + wf.totals.runs, 0);
}

export function ciDeliveryTabLabel(
  ci: CiTimingsSummary | undefined,
  delivery: DeliverySummary | undefined,
): string {
  if (delivery) {
    return `CI & Delivery (${formatNumber(delivery.totals.mergedPrs)} PRs)`;
  }
  if (ci) return `CI & Delivery (${formatNumber(totalCiRuns(ci))} CI runs)`;
  return "CI & Delivery";
}

export function ciDeliverySubtitleClause(
  ci: CiTimingsSummary | undefined,
  delivery: DeliverySummary | undefined,
): string {
  const parts: string[] = [];
  if (ci) {
    const primary = pickPrimaryWorkflow(ci);
    parts.push(
      primary && primary.totals.wallP50Ms !== null
        ? `${primary.workflow} p50 wall clock ${formatSpan(primary.totals.wallP50Ms)}`
        : `${formatNumber(totalCiRuns(ci))} CI workflow runs`,
    );
  }
  if (delivery) {
    const lead =
      delivery.totals.medianLeadTimeMs !== null
        ? ` (median lead ${formatSpan(delivery.totals.medianLeadTimeMs)})`
        : "";
    parts.push(`${formatNumber(delivery.totals.mergedPrs)} merged PRs${lead}`);
  }
  return parts.join(" and ");
}

function streakBadgeClass(conclusion: string | null): string {
  if (conclusion === "success") return "badge-good";
  if (
    conclusion === "failure" ||
    conclusion === "timed_out" ||
    conclusion === "startup_failure"
  ) {
    return "badge-bad";
  }
  return "badge-neutral";
}

function ciKpiCards(ci: CiTimingsSummary): KpiTuple[] {
  const cards: KpiTuple[] = [];
  const primary = pickPrimaryWorkflow(ci);
  if (primary) {
    const { totals } = primary;
    const gateBadge = primary.gate
      ? `<span class="badge badge-neutral">${escapeHtml(primary.gate)}</span>`
      : "";
    cards.push(
      [
        primary.workflow,
        "Wall clock (p50 / p90)",
        `${formatSpan(totals.wallP50Ms)} / ${formatSpan(totals.wallP90Ms)}`,
        `Queue lag p50 ${formatSpan(totals.startLagP50Ms)} / p90 ${formatSpan(totals.startLagP90Ms)} · ${formatNumber(totals.timedRuns)} timed runs`,
        gateBadge,
      ],
      [
        "Reliability",
        `${primary.workflow} rerun rate`,
        formatRatioPct(totals.rerunRate),
        `${formatNumber(totals.reruns)}/${formatNumber(totals.runs)} reruns · ${formatNumber(totals.flakyPasses)} flaky passes · ${formatNumber(totals.success)} passed · ${formatNumber(totals.failure)} failed`,
      ],
    );
  }
  const streaks = collectStreaks(ci);
  if (streaks.length > 0) {
    const green = streaks.filter(
      (item) => item.streak.lastConclusion === "success",
    ).length;
    const badge =
      green === streaks.length
        ? '<span class="badge badge-good">all green</span>'
        : '<span class="badge badge-bad">attention</span>';
    const detail = streaks
      .map(
        ({ streak }) =>
          `${streak.job}: ${streak.current} streak (best ${streak.longest})`,
      )
      .join(" · ");
    cards.push([
      "Nightly verification",
      "Passing streaks",
      `${green}/${streaks.length} green`,
      detail,
      badge,
    ]);
  }
  return cards;
}

export function pickTimeBuckets(wf: CiWorkflowSummary): {
  readonly cadence: string;
  readonly entries: ReadonlyArray<{
    readonly date: string;
    readonly stats: CiBucketStats;
  }>;
} {
  if (wf.daily.length > 45 && wf.weekly.length >= 2) {
    return {
      cadence: "Weekly",
      entries: wf.weekly.map((entry) => ({ date: entry.week, stats: entry })),
    };
  }
  if (wf.daily.length > 0) {
    return {
      cadence: "Daily",
      entries: wf.daily.map((entry) => ({ date: entry.date, stats: entry })),
    };
  }
  return {
    cadence: "Weekly",
    entries: wf.weekly.map((entry) => ({ date: entry.week, stats: entry })),
  };
}

function roundScale(ms: number | null, divisor: number): number {
  return ms === null ? 0 : Math.round((ms / divisor) * 10) / 10;
}

function renderCiChartCard(input: {
  readonly heading: string;
  readonly sub: string;
  readonly id: string;
  readonly dates: readonly string[];
  readonly primary: readonly number[];
  readonly secondary: readonly number[];
  readonly primaryLabel: string;
  readonly secondaryLabel: string;
  readonly unit: string;
  readonly milestones?: readonly UnifiedMilestone[];
}): string {
  const { primaryLabel, secondaryLabel } = input;
  const key = renderCodebaseSeriesKey({ primaryLabel, secondaryLabel });
  const svg = renderCodebaseDualSvg({
    ...input,
    ...(input.milestones ? { milestones: input.milestones } : {}),
  });
  return `<div><div class="panel-head"><div><h4>${escapeHtml(input.heading)}</h4><p class="muted">${escapeHtml(input.sub)}</p></div>${key}</div>${svg}</div>`;
}

function renderPrimaryCiCharts(
  primary: CiWorkflowSummary | undefined,
  milestones?: readonly UnifiedMilestone[],
): string {
  if (!primary) return "";
  const { cadence, entries } = pickTimeBuckets(primary);
  const timed = entries.filter((entry) => entry.stats.wallP50Ms !== null);
  if (timed.length === 0) return "";
  const dates = timed.map((entry) => entry.date);
  const prefix = `${primary.workflow} ${cadence.toLowerCase()}`;
  const card = (
    heading: string,
    sub: string,
    id: string,
    labels: readonly [string, string],
    unit: string,
    divisor: number,
    pick: (s: CiBucketStats) => readonly [number | null, number | null],
  ) =>
    renderCiChartCard({
      heading,
      sub,
      id,
      dates,
      primary: timed.map((e) => roundScale(pick(e.stats)[0], divisor)),
      secondary: timed.map((e) => roundScale(pick(e.stats)[1], divisor)),
      primaryLabel: labels[0],
      secondaryLabel: labels[1],
      unit,
      ...(milestones ? { milestones } : {}),
    });
  const wall = card(
    `${prefix} wall clock`,
    "Successful first-attempt runs measured to gate completion.",
    "ci-chart-wall-clock",
    ["Wall p50", "Wall p90"],
    "min",
    60_000,
    (s) => [s.wallP50Ms, s.wallP90Ms],
  );
  const lag = card(
    `${prefix} queue start lag`,
    "Time from workflow creation to first runner job start.",
    "ci-chart-start-lag",
    ["Start lag p50", "Start lag p90"],
    "s",
    1_000,
    (s) => [s.startLagP50Ms, s.startLagP90Ms],
  );
  return `<div class="two-col-charts">\n${wall}\n${lag}\n</div>`;
}

function renderWorkflowsTable(ci: CiTimingsSummary): string {
  const rows = ci.workflows.map((wf) => {
    const { totals } = wf;
    const range =
      wf.firstRunDate && wf.lastRunDate
        ? `${formatIsoDate(wf.firstRunDate)} – ${formatIsoDate(wf.lastRunDate)}`
        : "No runs";
    const gateHtml = wf.gate
      ? ` <span class="badge badge-neutral">${escapeHtml(wf.gate)}</span>`
      : "";
    const turboText = totals.turbo
      ? `${formatRatioPct(totals.turbo.hitRate)} (${formatNumber(totals.turbo.hit)}/${formatNumber(totals.turbo.hit + totals.turbo.miss)})`
      : "—";
    return tableRow([
      `<code>${escapeHtml(wf.workflow)}</code>${gateHtml}`,
      escapeHtml(range),
      `${formatNumber(totals.runs)} <span class="muted">(${formatNumber(totals.success)} ok / ${formatNumber(totals.failure)} fail / ${formatNumber(totals.cancelled)} cancel)</span>`,
      `<code>${escapeHtml(`${formatSpan(totals.wallP50Ms)} / ${formatSpan(totals.wallP90Ms)}`)}</code>`,
      `<code>${escapeHtml(`${formatSpan(totals.startLagP50Ms)} / ${formatSpan(totals.startLagP90Ms)}`)}</code>`,
      `<code>${escapeHtml(`${formatRatioPct(totals.rerunRate)} (${formatNumber(totals.flakyPasses)} flaky)`)}</code>`,
      `<code>${escapeHtml(turboText)}</code>`,
    ]);
  });
  const cols = [
    "Workflow",
    "Window",
    "Runs",
    "Wall p50 / p90",
    "Start lag p50 / p90",
    "Reruns / flaky",
    "Turbo hit rate",
  ];
  return renderDataTable("ci-workflows-table", cols, rows);
}

function renderLaneBars(
  id: string,
  lanes: readonly CiLaneShare[],
  emptyMessage: string,
  secondary = false,
): string {
  return renderMetricBars(
    id,
    lanes.map((lane) => {
      const pct = `${(lane.share * 100).toFixed(1)}%`;
      return {
        label: lane.lane,
        metric: lane.share,
        valueText: `${formatNumber(lane.runs)} runs · ${pct}`,
        tip: `${lane.lane}: last to finish on ${formatNumber(lane.runs)} timed runs (${pct})`,
      };
    }),
    { emptyMessage, secondary },
  );
}

function renderCriticalPathPanel(ci: CiTimingsSummary): string {
  const primary = pickPrimaryWorkflow(ci);
  if (!primary) return "";
  const allBars = renderLaneBars(
    "ci-last-to-finish-all",
    primary.lastToFinish,
    "No timed runs recorded yet.",
  );
  const recentBars = renderLaneBars(
    "ci-last-to-finish-recent",
    primary.lastToFinishRecent,
    "No recent timed runs recorded yet.",
    true,
  );
  return renderTwoColPanel({
    id: "ci-critical-path-panel",
    title: "Critical path (last lane to finish)",
    subtitle: `Which job or called workflow held the critical path on successful first-attempt ${primary.workflow} runs.`,
    left: `<div class="hotspot-col"><h4>All recorded runs (${escapeHtml(primary.workflow)})</h4>${allBars}</div>`,
    right: `<div class="hotspot-col"><h4>Last ${formatNumber(ci.recentDays)} days (${escapeHtml(primary.workflow)})</h4>${recentBars}</div>`,
  });
}

function renderTurboPanel(ci: CiTimingsSummary): string {
  const withTurbo = ci.workflows.filter((wf) => wf.totals.turbo !== null);
  if (withTurbo.length === 0) {
    return renderPanel(
      "Turbo cache hit rate",
      "Remote/local Turborepo cache efficiency parsed from CI job logs.",
      '<p class="muted" id="ci-turbo-empty">Turbo log scanning was not enabled for this snapshot (all workflows reported <code>turbo: null</code>).</p>',
      { id: "ci-turbo-panel" },
    );
  }
  const rows = withTurbo.map((wf) => {
    const turbo = wf.totals.turbo;
    if (!turbo) return "";
    return tableRow([
      `<code>${escapeHtml(wf.workflow)}</code>`,
      formatNumber(turbo.hit),
      formatNumber(turbo.miss),
      formatNumber(turbo.bypass),
      `<code>${escapeHtml(formatRatioPct(turbo.hitRate))}</code>`,
    ]);
  });
  return renderPanel(
    "Turbo cache hit rate",
    "Cache hits, misses, and bypasses parsed from CI logs across tracked workflows.",
    renderDataTable(
      "ci-turbo-table",
      ["Workflow", "Cache hits", "Cache misses", "Bypass", "Hit rate"],
      rows,
    ),
    { id: "ci-turbo-panel" },
  );
}

function renderFlakinessPanel(
  ci: CiTimingsSummary,
  milestones?: readonly UnifiedMilestone[],
): string {
  const primary = pickPrimaryWorkflow(ci);
  const parts: string[] = [];
  if (primary) {
    const { cadence, entries } = pickTimeBuckets(primary);
    const nonEmpty = entries.filter((entry) => entry.stats.runs > 0);
    if (nonEmpty.length > 0) {
      parts.push(
        renderCiChartCard({
          heading: `${primary.workflow} ${cadence.toLowerCase()} reruns & flaky passes`,
          sub: "Rerun rate (%) against runs that failed an earlier attempt and passed on rerun.",
          id: "ci-chart-reruns",
          dates: nonEmpty.map((entry) => entry.date),
          primary: nonEmpty.map((entry) =>
            entry.stats.rerunRate === null
              ? 0
              : Math.round(entry.stats.rerunRate * 1000) / 10,
          ),
          secondary: nonEmpty.map((entry) => entry.stats.flakyPasses),
          primaryLabel: "Rerun rate (%)",
          secondaryLabel: "Flaky passes",
          unit: "% / runs",
          ...(milestones ? { milestones } : {}),
        }),
      );
    }
  }
  const rows = ci.workflows.map((wf) =>
    tableRow([
      `<code>${escapeHtml(wf.workflow)}</code>`,
      formatNumber(wf.totals.runs),
      formatNumber(wf.totals.reruns),
      `<code>${escapeHtml(formatRatioPct(wf.totals.rerunRate))}</code>`,
      formatNumber(wf.totals.flakyPasses),
    ]),
  );
  const cols = ["Workflow", "Runs", "Reruns", "Rerun rate", "Flaky passes"];
  parts.push(renderDataTable("ci-flakiness-table", cols, rows));
  return renderPanel(
    "Reruns & flakiness",
    "Workflow attempts greater than 1 and runs that succeeded after an earlier failure.",
    parts.join("\n"),
    { id: "ci-flakiness-panel" },
  );
}

function renderStreaksPanel(ci: CiTimingsSummary): string {
  const streaks = collectStreaks(ci);
  if (streaks.length === 0) {
    return renderPanel(
      "Nightly verification streaks",
      "Consecutive scheduled pass streaks for formal and fuzz verification jobs.",
      '<p class="muted" id="ci-streaks-empty">No scheduled verification streaks recorded yet.</p>',
      { id: "ci-streaks-panel" },
    );
  }
  const badges = streaks
    .map(
      ({ streak }) =>
        `<span class="badge ${streakBadgeClass(streak.lastConclusion)}">${escapeHtml(streak.job)}: ${formatNumber(streak.current)} current (best ${formatNumber(streak.longest)})</span>`,
    )
    .join(" ");
  const rows = streaks.map(({ workflow, streak }) =>
    tableRow([
      `<strong>${escapeHtml(streak.job)}</strong>`,
      `<code>${escapeHtml(workflow)}</code>`,
      `<span class="badge ${streakBadgeClass(streak.lastConclusion)}">${escapeHtml(streak.lastConclusion ?? "no runs")}</span>`,
      streak.lastRunDate ? escapeHtml(formatIsoDate(streak.lastRunDate)) : "—",
      formatNumber(streak.current),
      formatNumber(streak.longest),
      escapeHtml(formatRate(streak.passes, streak.runs)),
      formatNumber(streak.failures),
    ]),
  );
  const headers = [
    "Job",
    "Workflow",
    "Latest",
    "Last run",
    "Current streak",
    "Longest streak",
    "Pass rate",
    "Failures",
  ];
  return renderPanel(
    "Nightly verification streaks",
    "Consecutive passing scheduled runs for Kani proofs and Nightly libFuzzer.",
    `<div class="pill-list" id="ci-streaks-badges">${badges}</div>\n${renderDataTable("ci-streaks-table", headers, rows)}`,
    { id: "ci-streaks-panel" },
  );
}

/** Render the static CI & Delivery section when either feed is supplied. */
export function renderCiDeliveryView(
  ci: CiTimingsSummary | undefined,
  delivery: DeliverySummary | undefined,
  milestones?: readonly UnifiedMilestone[],
): string {
  if (!ci && !delivery) return "";
  const kpis: KpiTuple[] = [
    ...(ci ? ciKpiCards(ci) : []),
    ...(delivery ? deliveryKpiCards(delivery) : []),
  ];
  const sections: string[] = [
    `<div class="kpi-grid" id="ci-kpis">${kpis.map(renderKpiCard).join("\n")}</div>`,
  ];
  if (ci) {
    sections.push(
      renderPanel(
        "CI wall-clock & workflow summary",
        `Tracked GitHub Actions workflows for ${ci.repo}; generated ${ci.generatedAt.slice(0, 16).replace("T", " ")} UTC.`,
        [
          renderPrimaryCiCharts(pickPrimaryWorkflow(ci), milestones),
          renderWorkflowsTable(ci),
        ]
          .filter(Boolean)
          .join("\n"),
        { id: "ci-wall-clock-panel" },
      ),
      renderCriticalPathPanel(ci),
      renderTurboPanel(ci),
      renderFlakinessPanel(ci, milestones),
      renderStreaksPanel(ci),
    );
  }
  if (delivery) sections.push(renderDeliveryPanels(delivery, milestones));
  return `<section class="section-ci" id="section-ci">${sections.filter(Boolean).join("\n")}</section>`;
}
