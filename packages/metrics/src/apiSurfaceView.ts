/**
 * Renders the API Surface view: the endpoints `packages/api` registered with
 * Hono on each commit day (`packages/metrics/data/apiSurface.json`).
 */

import {
  type ApiSurfaceHistory,
  type ResolvedApiSurfaceDay,
  resolveApiSurfaceDays,
} from "./apiSurface";
import {
  diffEndpoints,
  orderedMethodCounts,
  splitEndpoint,
  summarizeEndpoints,
} from "./apiSurfaceLogic";
import type { UnifiedMilestone } from "./milestones";
import { renderCodebaseDualSvg, renderCodebaseSeriesKey } from "./svgCharts";
import {
  escapeHtml,
  formatIsoDate,
  formatNumber,
  GITHUB_REPO_URL,
} from "./web";

const RECENT_WINDOW_DAYS = 30;
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function countMethod(endpoints: readonly string[], method: string): number {
  return endpoints.filter(
    (endpoint) => splitEndpoint(endpoint).method === method,
  ).length;
}

function countWrites(endpoints: readonly string[]): number {
  return endpoints.filter((endpoint) =>
    WRITE_METHODS.has(splitEndpoint(endpoint).method),
  ).length;
}

function shiftIsoDate(date: string, days: number): string {
  const shifted = new Date(`${date}T00:00:00Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
}

function formatSigned(value: number): string {
  if (value === 0) return "0";
  return `${value > 0 ? "+" : "−"}${formatNumber(Math.abs(value))}`;
}

/** One KPI card; the Formal Verification view reuses it. */
export function kpiCard(input: {
  readonly dim: string;
  readonly label: string;
  readonly value: string;
  readonly sub: string;
}): string {
  return `<article class="kpi-card"><div class="kpi-head"><span class="kpi-dim">${escapeHtml(input.dim)}</span></div><div class="kpi-label">${escapeHtml(input.label)}</div><div class="kpi-row"><strong class="kpi-val">${escapeHtml(input.value)}</strong></div><div class="kpi-sub">${escapeHtml(input.sub)}</div></article>`;
}

function renderKpis(days: readonly ResolvedApiSurfaceDay[]): string {
  const latest = days.at(-1);
  if (!latest) return "";
  const summary = summarizeEndpoints(latest.endpointList);
  const reads = countMethod(latest.endpointList, "GET");
  const since = shiftIsoDate(latest.date, -RECENT_WINDOW_DAYS);
  const baseline =
    days.findLast((day) => day.date <= since)?.endpointList ?? [];
  const recent = diffEndpoints(baseline, latest.endpointList);
  const firstApiDay = days.find((day) => day.endpoints > 0);
  const changeDays = days.filter(
    (day) => day.added.length + day.removed.length > 0,
  ).length;
  return [
    `<div class="kpi-grid">`,
    kpiCard({
      dim: "Surface",
      label: "HTTP endpoints",
      value: formatNumber(latest.endpoints),
      sub: `${formatNumber(summary.paths)} route paths · ${summary.areas.length} areas`,
    }),
    kpiCard({
      dim: "Reads",
      label: "GET endpoints",
      value: formatNumber(reads),
      sub: `${formatNumber(countWrites(latest.endpointList))} writes (POST, PUT, PATCH, DELETE)`,
    }),
    kpiCard({
      dim: `${RECENT_WINDOW_DAYS} days`,
      label: "Net change",
      value: formatSigned(recent.added.length - recent.removed.length),
      sub: `+${recent.added.length} added · −${recent.removed.length} removed since ${formatIsoDate(since)}`,
    }),
    kpiCard({
      dim: "Churn",
      label: "Days the API changed",
      value: formatNumber(changeDays),
      sub: firstApiDay
        ? `since ${formatIsoDate(firstApiDay.date)} (${formatNumber(firstApiDay.endpoints)} endpoints)`
        : "no endpoints recorded",
    }),
    `</div>`,
  ].join("\n");
}

function renderAreaEndpoints(endpoints: readonly string[]): string {
  const items = endpoints
    .map((endpoint) => {
      const { method, path } = splitEndpoint(endpoint);
      return `<li><code class="area-method">${escapeHtml(method)}</code><code class="area-path">${escapeHtml(path)}</code></li>`;
    })
    .join("");
  return `<ul class="area-endpoints">${items}</ul>`;
}

/** One disclosure per area: its bar is the summary, its endpoints the body. */
function renderAreaBreakdown(latest: ResolvedApiSurfaceDay): string {
  const { areas } = summarizeEndpoints(latest.endpointList);
  const maxCount = Math.max(1, ...areas.map((area) => area.endpoints));
  const rows = areas
    .map((area) => {
      const methods = orderedMethodCounts(area.methods)
        .map(({ method, count }) => `${method} ${count}`)
        .join(" · ");
      const tip = `${area.area} — ${area.endpoints} endpoints (${methods})`;
      const width = ((area.endpoints / maxCount) * 100).toFixed(2);
      return `<details class="area-row"><summary class="bar-row" aria-label="${escapeHtml(tip)}"><span class="bar-meta"><span class="area-label"><span class="area-caret" aria-hidden="true"></span><code class="bar-name">${escapeHtml(area.area)}</code></span><span class="bar-num">${escapeHtml(`${area.endpoints} · ${methods}`)}</span></span><span class="bar-track"><span class="bar-fill" style="width:${width}%"></span></span></summary>${renderAreaEndpoints(area.endpointList)}</details>`;
    })
    .join("\n");
  return `<section class="panel"><div class="panel-head"><div><h3>Endpoints by area</h3><p class="muted">Latest snapshot grouped by first path segment, with each area's HTTP methods. Select an area to list its endpoints.</p></div></div><div id="api-area-bars">${rows}</div></section>`;
}

function renderMethodTable(latest: ResolvedApiSurfaceDay): string {
  const { methods, endpoints } = summarizeEndpoints(latest.endpointList);
  const rows = orderedMethodCounts(methods)
    .map(({ method, count }) => {
      const share = endpoints === 0 ? 0 : (count / endpoints) * 100;
      return `<tr><td><code>${escapeHtml(method)}</code></td><td class="num">${escapeHtml(formatNumber(count))}</td><td class="num">${share.toFixed(1)}%</td></tr>`;
    })
    .join("\n");
  return `<section class="panel"><div class="panel-head"><div><h3>Endpoints by method</h3><p class="muted">Latest snapshot.</p></div></div><div class="scroll-box"><table class="data-table"><thead><tr><th>Method</th><th class="num">Endpoints</th><th class="num">Share</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

function renderEndpointChanges(day: ResolvedApiSurfaceDay): string {
  const lines = [
    ...day.added.map((endpoint) => ({ sign: "+", endpoint })),
    ...day.removed.map((endpoint) => ({ sign: "−", endpoint })),
  ];
  return lines
    .map(
      ({ sign, endpoint }) =>
        `<div class="api-change"><span class="api-change-sign">${sign}</span><code>${escapeHtml(endpoint)}</code></div>`,
    )
    .join("");
}

function renderChangeLog(days: readonly ResolvedApiSurfaceDay[]): string {
  const changed = days
    .filter((day) => day.added.length + day.removed.length > 0)
    .reverse();
  const rows = changed
    .map((day) => {
      const delta = `+${day.added.length} / −${day.removed.length}`;
      return `<tr><td><a href="${GITHUB_REPO_URL}/commit/${escapeHtml(day.revision)}">${escapeHtml(formatIsoDate(day.date))}</a></td><td class="num">${escapeHtml(formatNumber(day.endpoints))}</td><td class="num"><span class="badge badge-neutral">${escapeHtml(delta)}</span></td><td class="api-change-list">${renderEndpointChanges(day)}</td></tr>`;
    })
    .join("\n");
  return [
    `<section class="panel" id="api-changes"><div class="panel-head"><div><h3>API changes</h3><p class="muted">Every commit day that added or removed an endpoint, newest first, compared with the commit day before it (${changed.length} days).</p></div></div>`,
    `<div class="scroll-box scroll-box-tall"><table class="data-table"><thead><tr><th>Day</th><th class="num">Endpoints</th><th class="num">Change</th><th>Endpoints added (+) or removed (−)</th></tr></thead><tbody>${rows}</tbody></table></div></section>`,
  ].join("\n");
}

export function apiSurfaceTabLabel(history: ApiSurfaceHistory): string {
  const latest = history.days.at(-1);
  return `API Surface (${latest ? formatNumber(latest.endpoints) : 0} endpoints)`;
}

export function renderApiSurfaceView(
  history: ApiSurfaceHistory,
  milestones?: readonly UnifiedMilestone[],
): string {
  const days = resolveApiSurfaceDays(history.days);
  const latest = days.at(-1);
  if (!latest) {
    return `<div class="section-api"><section class="panel"><p class="muted">No API surface recorded yet. Run <code>bun run metrics:api</code>.</p></section></div>`;
  }
  const seriesLabels = {
    primaryLabel: "All endpoints",
    secondaryLabel: "GET endpoints",
  } as const;
  const chart = renderCodebaseDualSvg({
    id: "api-chart-endpoints",
    dates: days.map((day) => day.date),
    primary: days.map((day) => day.endpoints),
    secondary: days.map((day) => countMethod(day.endpointList, "GET")),
    ...seriesLabels,
    unit: "endpoints",
    ...(milestones ? { milestones } : {}),
  });
  return [
    `<div class="section-api">`,
    renderKpis(days),
    `<section class="panel"><div class="panel-head"><div><h3>API endpoints over time</h3><p class="muted">HTTP endpoints Hono registers for <code>packages/api</code> on the last commit of each day, read from each historic checkout.</p></div>${renderCodebaseSeriesKey(seriesLabels)}</div>${chart}</section>`,
    `<div class="two-col-charts">`,
    renderAreaBreakdown(latest),
    renderMethodTable(latest),
    `</div>`,
    renderChangeLog(days),
    `</div>`,
  ].join("\n");
}
