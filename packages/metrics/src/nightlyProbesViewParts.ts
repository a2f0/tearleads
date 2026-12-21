/**
 * Shared formatting, trend-chart, and subpanel HTML helpers for the
 * Automated Nightly Watch (`#nightly-probes`) section.
 */

import type {
  NightlyBrowserName,
  NightlyProbeRun,
  NightlyProbeStatus,
  NightlyRunStatus,
} from "./nightlyProbesTypes";
import { renderDataTable } from "./reviewsViewParts";
import { renderCodebaseDualSvg, renderCodebaseSeriesKey } from "./svgCharts";
import { escapeHtml, formatNumber, GITHUB_REPO_URL } from "./web";

export const BROWSER_LABELS: Readonly<Record<NightlyBrowserName, string>> = {
  chromium: "Chromium",
  firefox: "Firefox",
  webkit: "WebKit (Safari)",
};

export function statusBadge(
  status: NightlyRunStatus | NightlyProbeStatus,
): string {
  const cls =
    status === "ok"
      ? "badge badge-good"
      : status === "partial" || status === "skipped"
        ? "badge badge-warn"
        : "badge badge-bad";
  return `<span class="${cls}">${escapeHtml(status)}</span>`;
}

export function formatKb(bytes: number | null): string {
  return bytes === null ? "—" : `${(bytes / 1_000).toFixed(1)} KB`;
}

export function formatMbOrKb(bytes: number | null): string {
  if (bytes === null) return "—";
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(2)} MB`;
  return bytes >= 1_000
    ? `${(bytes / 1_000).toFixed(1)} KB`
    : `${formatNumber(bytes)} B`;
}

export function formatMs(ms: number | null): string {
  if (ms === null) return "—";
  if (ms >= 100) return `${Math.round(ms)} ms`;
  return ms >= 10 ? `${ms.toFixed(1)} ms` : `${ms.toFixed(2)} ms`;
}

export function revisionLink(revision: string): string {
  return `<a href="${GITHUB_REPO_URL}/commit/${encodeURIComponent(revision)}"><code>${escapeHtml(revision.slice(0, 9))}</code></a>`;
}

export function renderNightlySubpanel(
  id: string,
  title: string,
  subtitleHtml: string,
  headRight: string,
  body: string,
): string {
  return `<div class="np-subpanel" id="${id}">\n<div class="panel-head"><div><h4>${title}</h4><p class="muted">${subtitleHtml}</p></div>${headRight}</div>\n${body}\n</div>`;
}

export type TrendChartInput = Parameters<typeof renderCodebaseDualSvg>[0] & {
  readonly emptyMessage: string;
};

export function renderNightlyTrendChart(input: TrendChartInput): string {
  if (input.dates.length === 0) {
    return `<p class="muted">${escapeHtml(input.emptyMessage)}</p>`;
  }
  const key = renderCodebaseSeriesKey({
    primaryLabel: `${input.primaryLabel} (${input.unit})`,
    secondaryLabel: `${input.secondaryLabel ?? ""} (${input.unit})`,
  });
  return `${key}\n${renderCodebaseDualSvg(input)}`;
}

export function buildRunSeries(
  runs: readonly NightlyProbeRun[],
  include: (run: NightlyProbeRun) => boolean,
  pickPrimary: (run: NightlyProbeRun) => number,
  pickSecondary: (run: NightlyProbeRun) => number,
) {
  const matched = runs.filter(include);
  return {
    dates: matched.map((run) => run.date),
    primary: matched.map(pickPrimary),
    secondary: matched.map(pickSecondary),
  };
}

export function renderProbeSeriesSubpanel(input: {
  readonly id: string;
  readonly title: string;
  readonly subtitleHtml: string;
  readonly headRight: string;
  readonly chart: TrendChartInput;
  readonly tableId: string;
  readonly headers: readonly string[];
  readonly rows: readonly string[];
}): string {
  return renderNightlySubpanel(
    input.id,
    input.title,
    input.subtitleHtml,
    input.headRight,
    `${renderNightlyTrendChart(input.chart)}\n${renderDataTable(input.tableId, input.headers, input.rows)}`,
  );
}
