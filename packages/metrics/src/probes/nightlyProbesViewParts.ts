/**
 * Shared formatting, trend-chart, and subpanel HTML helpers for the
 * Automated Nightly Watch (`#nightly-probes`) section.
 */

import { renderDataTable } from "../reviews/reviewsViewParts";
import { renderCodebaseDualSvg, renderCodebaseSeriesKey } from "../svgCharts";
import { escapeHtml, formatNumber, GITHUB_REPO_URL } from "../web";
import type {
  NightlyBrowserName,
  NightlyProbeRun,
  NightlyProbeStatus,
  NightlyRunStatus,
} from "./nightlyProbesTypes";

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
  headRightHtml: string,
  bodyHtml: string,
): string {
  return `<div class="np-subpanel" id="${escapeHtml(id)}">\n<div class="panel-head"><div><h4>${escapeHtml(title)}</h4><p class="muted">${subtitleHtml}</p></div>${headRightHtml}</div>\n${bodyHtml}\n</div>`;
}

export type TrendChartInput = Parameters<typeof renderCodebaseDualSvg>[0] & {
  readonly emptyMessage: string;
};

export function renderNightlyTrendChart(input: TrendChartInput): string {
  if (input.dates.length === 0) {
    return `<p class="muted">${escapeHtml(input.emptyMessage)}</p>`;
  }
  const key =
    input.secondary !== undefined && input.secondaryLabel
      ? renderCodebaseSeriesKey({
          primaryLabel: `${input.primaryLabel} (${input.unit})`,
          secondaryLabel: `${input.secondaryLabel} (${input.unit})`,
        })
      : `<ul class="cb-key"><li><svg class="cb-key-swatch" viewBox="0 0 22 6" aria-hidden="true"><line x1="1" y1="3" x2="21" y2="3" stroke="var(--accent)" stroke-width="2" /></svg>${escapeHtml(`${input.primaryLabel} (${input.unit})`)}</li></ul>`;
  return `${key}\n${renderCodebaseDualSvg(input)}`;
}

export function buildRunSeries(
  runs: readonly NightlyProbeRun[],
  pickPrimary: (run: NightlyProbeRun) => number | null,
  pickSecondary: (run: NightlyProbeRun) => number | null,
  primaryLabel: string,
  secondaryLabel: string,
): {
  readonly dates: readonly string[];
  readonly primary: readonly number[];
  readonly secondary?: readonly number[];
  readonly primaryLabel: string;
  readonly secondaryLabel?: string;
} {
  const both = runs.flatMap((run) => {
    const p = pickPrimary(run);
    const s = pickSecondary(run);
    return p !== null && s !== null ? [{ date: run.date, p, s }] : [];
  });
  if (both.length > 0) {
    return {
      dates: both.map((item) => item.date),
      primary: both.map((item) => item.p),
      secondary: both.map((item) => item.s),
      primaryLabel,
      secondaryLabel,
    };
  }
  const primaryOnly = runs.flatMap((run) => {
    const p = pickPrimary(run);
    return p !== null ? [{ date: run.date, p }] : [];
  });
  if (primaryOnly.length > 0) {
    return {
      dates: primaryOnly.map((item) => item.date),
      primary: primaryOnly.map((item) => item.p),
      primaryLabel,
    };
  }
  const secondaryOnly = runs.flatMap((run) => {
    const s = pickSecondary(run);
    return s !== null ? [{ date: run.date, s }] : [];
  });
  return {
    dates: secondaryOnly.map((item) => item.date),
    primary: secondaryOnly.map((item) => item.s),
    primaryLabel: secondaryLabel,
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
