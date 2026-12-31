/**
 * Static HTML + inline SVG panels for the Delivery half of the CI & Delivery
 * tab: merged PR throughput, open-to-merge lead time, PR size distribution,
 * Conventional Commit type mix, and optional public repository traffic.
 */

import type { UnifiedMilestone } from "../milestones";
import {
  formatRate,
  formatSpan,
  type KpiTuple,
  renderDataTable,
  renderMetricBars,
  renderPanel,
  renderTwoColPanel,
  tableRow,
} from "../reviews/reviewsViewParts";
import { renderCodebaseDualSvg, renderCodebaseSeriesKey } from "../svgCharts";
import { escapeHtml, formatIsoDate, formatNumber } from "../web";
import {
  DELIVERY_COMMIT_TYPES,
  type DeliverySizeBucketDef,
  type DeliveryStats,
  type DeliverySummary,
  type DeliveryTraffic,
} from "./ciDeliveryTypes";

function roundMinutes(ms: number | null): number {
  return ms === null ? 0 : Math.round((ms / 60_000) * 10) / 10;
}

function sizeBucketLabel(def: DeliverySizeBucketDef): string {
  const code = def.bucket.toUpperCase();
  return def.maxLines === null
    ? `${code} (${formatNumber(def.minLines)}+ lines)`
    : `${code} (${formatNumber(def.minLines)}–${formatNumber(def.maxLines)} lines)`;
}

function renderThroughputAndLeadTime(
  summary: DeliverySummary,
  milestones?: readonly UnifiedMilestone[],
): string {
  const useWeekly = summary.weekly.length > 0;
  const buckets: readonly {
    readonly date: string;
    readonly stats: DeliveryStats;
  }[] = useWeekly
    ? summary.weekly.map((entry) => ({ date: entry.week, stats: entry }))
    : summary.daily.map((entry) => ({ date: entry.date, stats: entry }));
  const cadence = useWeekly ? "Weekly" : "Daily";
  const rangeText =
    summary.firstMergedDate && summary.lastMergedDate
      ? `${formatIsoDate(summary.firstMergedDate)} – ${formatIsoDate(summary.lastMergedDate)}`
      : "No merged pull requests recorded";

  if (buckets.length === 0) {
    return renderPanel(
      "Delivery throughput & lead time",
      rangeText,
      '<p class="muted">No merged pull request history recorded yet.</p>',
      { id: "delivery-throughput-panel" },
    );
  }

  const dates = buckets.map((item) => item.date);
  const prsChart = renderCodebaseDualSvg({
    id: "delivery-chart-prs",
    dates,
    primary: buckets.map((item) => item.stats.mergedPrs),
    primaryLabel: "Merged PRs",
    unit: "PRs",
    ...(milestones ? { milestones } : {}),
  });
  const leadLabels = {
    primaryLabel: "Median lead time",
    secondaryLabel: "p90 lead time",
  } as const;
  const leadChart = renderCodebaseDualSvg({
    id: "delivery-chart-lead-time",
    dates,
    primary: buckets.map((item) => roundMinutes(item.stats.medianLeadTimeMs)),
    secondary: buckets.map((item) => roundMinutes(item.stats.p90LeadTimeMs)),
    ...leadLabels,
    unit: "min",
    ...(milestones ? { milestones } : {}),
  });
  const medianLines =
    summary.totals.medianLinesChanged !== null
      ? `${formatNumber(summary.totals.medianLinesChanged)} lines changed`
      : "n/a";
  return renderTwoColPanel({
    id: "delivery-throughput-panel",
    title: "Delivery throughput & lead time",
    subtitle: `${cadence} merged PR count and open-to-merge latency for ${summary.repo} (${rangeText}).`,
    left: `<div><h4>${cadence} merged PR volume</h4><p class="muted">${formatNumber(summary.totals.mergedPrs)} merged PRs · median ${medianLines}</p>${prsChart}</div>`,
    right: `<div><div class="panel-head"><div><h4>${cadence} open → merge lead time</h4><p class="muted">Overall median ${escapeHtml(formatSpan(summary.totals.medianLeadTimeMs))} · p90 ${escapeHtml(formatSpan(summary.totals.p90LeadTimeMs))}</p></div>${renderCodebaseSeriesKey(leadLabels)}</div>${leadChart}</div>`,
  });
}

function renderSizeAndTypeMix(summary: DeliverySummary): string {
  const totalPrs = summary.totals.mergedPrs;
  const toRows = (pairs: ReadonlyArray<readonly [string, number]>) =>
    pairs.map(([label, count]) => {
      const valueText = formatRate(count, totalPrs);
      return { label, metric: count, valueText, tip: `${label}: ${valueText}` };
    });
  const sizeBars = renderMetricBars(
    "delivery-sizes",
    toRows(
      summary.sizeBuckets.map(
        (def) =>
          [sizeBucketLabel(def), summary.totals.sizes[def.bucket]] as const,
      ),
    ),
    { emptyMessage: "No PR size data recorded." },
  );
  const typeBars = renderMetricBars(
    "delivery-types",
    toRows(
      DELIVERY_COMMIT_TYPES.map(
        (type) => [type, summary.totals.types[type]] as const,
      ),
    ),
    { emptyMessage: "No commit type data recorded.", secondary: true },
  );
  return renderTwoColPanel({
    id: "delivery-mix-panel",
    title: "PR size distribution & commit type mix",
    subtitle:
      "Lines changed (additions + deletions) across merged PRs and Conventional Commit prefix counts from merged PR titles.",
    left: `<div class="hotspot-col"><h4>PR size distribution (lines changed)</h4>${sizeBars}</div>`,
    right: `<div class="hotspot-col"><h4>Conventional Commit type mix</h4>${typeBars}</div>`,
  });
}

function renderTrafficPanel(
  traffic: DeliveryTraffic,
  milestones?: readonly UnifiedMilestone[],
): string {
  const totalViews = traffic.daily.reduce((sum, day) => sum + day.views, 0);
  const totalUniques = traffic.daily.reduce((sum, day) => sum + day.uniques, 0);
  const labels = {
    primaryLabel: "Views",
    secondaryLabel: "Unique visitors",
  } as const;
  const chart =
    traffic.daily.length > 0
      ? renderCodebaseDualSvg({
          id: "delivery-chart-traffic",
          dates: traffic.daily.map((day) => day.date),
          primary: traffic.daily.map((day) => day.views),
          secondary: traffic.daily.map((day) => day.uniques),
          ...labels,
          unit: "visits",
          ...(milestones ? { milestones } : {}),
        })
      : '<p class="muted">No daily traffic data recorded yet.</p>';
  const weeklyRows = traffic.weekly.map((week) =>
    tableRow([
      escapeHtml(formatIsoDate(week.week)),
      formatNumber(week.days),
      formatNumber(week.views),
      formatNumber(week.uniques),
    ]),
  );
  const table =
    weeklyRows.length > 0
      ? renderDataTable(
          "delivery-traffic-weekly",
          ["Week starting", "Days", "Views", "Sum of daily uniques"],
          weeklyRows,
        )
      : "";
  const rangeText =
    traffic.firstDate && traffic.lastDate
      ? `${formatIsoDate(traffic.firstDate)} – ${formatIsoDate(traffic.lastDate)}`
      : "No dates recorded";
  const subtitle = `Public repository traffic (${rangeText}; as of ${traffic.asOf.slice(0, 16).replace("T", " ")} UTC · ${formatNumber(totalViews)} views across ${traffic.daily.length} days, ${formatNumber(totalUniques)} sum of daily uniques).`;
  return renderPanel(
    "Public repository traffic",
    subtitle,
    [chart, table].filter(Boolean).join("\n"),
    {
      id: "delivery-traffic-panel",
      headExtra: renderCodebaseSeriesKey(labels),
    },
  );
}

export function deliveryKpiCards(delivery: DeliverySummary): KpiTuple[] {
  const range =
    delivery.firstMergedDate && delivery.lastMergedDate
      ? `${formatIsoDate(delivery.firstMergedDate)} – ${formatIsoDate(delivery.lastMergedDate)}`
      : "No merged dates";
  const linesSub =
    delivery.totals.medianLinesChanged !== null
      ? ` · median ${formatNumber(delivery.totals.medianLinesChanged)} lines changed`
      : "";
  return [
    [
      "Delivery",
      "Merged pull requests",
      formatNumber(delivery.totals.mergedPrs),
      `${range}${linesSub}`,
    ],
    [
      "Cycle time",
      "Median open → merge",
      formatSpan(delivery.totals.medianLeadTimeMs),
      `p90 ${formatSpan(delivery.totals.p90LeadTimeMs)} across ${formatNumber(delivery.totals.mergedPrs)} merged PRs`,
    ],
  ];
}

export function renderDeliveryPanels(
  summary: DeliverySummary,
  milestones?: readonly UnifiedMilestone[],
): string {
  return [
    renderThroughputAndLeadTime(summary, milestones),
    renderSizeAndTypeMix(summary),
    ...(summary.traffic
      ? [renderTrafficPanel(summary.traffic, milestones)]
      : []),
  ].join("\n");
}
