/**
 * Small HTML building blocks shared by the Agent Reviews and CI & Delivery tab
 * renderers.
 */

import { escapeHtml, formatNumber } from "../web";
import { formatReviewDuration } from "./reviewsExplorer";

export type KpiTuple = readonly [
  dim: string,
  label: string,
  value: string,
  sub: string,
  badge?: string,
];

export function renderKpiCard([
  dim,
  label,
  value,
  sub,
  badge = "",
]: KpiTuple): string {
  return `<article class="kpi-card"><div class="kpi-head"><span class="kpi-dim">${escapeHtml(dim)}</span>${badge}</div><div class="kpi-label">${escapeHtml(label)}</div><div class="kpi-row"><strong class="kpi-val">${escapeHtml(value)}</strong></div><div class="kpi-sub">${escapeHtml(sub)}</div></article>`;
}

export function formatRate(numerator: number, denominator: number): string {
  if (denominator === 0) return "n/a";
  const pct = Math.round((numerator / denominator) * 1000) / 10;
  return `${formatNumber(numerator)}/${formatNumber(denominator)} (${pct}%)`;
}

export function formatRatioPct(ratio: number | null): string {
  return ratio === null
    ? "n/a"
    : `${(Math.round(ratio * 1000) / 10).toFixed(1)}%`;
}

/** Run durations: the explorer's formatter, so the page has one copy. */
export function formatDuration(ms: number | null): string {
  return formatReviewDuration(ms);
}

/** Durations that can run to hours or days: "45.0 s", "2h 20m", "3d 4h". */
export function formatSpan(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 3_600_000) return formatDuration(ms);
  const totalMinutes = Math.round(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  if (hours < 48) {
    return `${hours}h ${String(totalMinutes % 60).padStart(2, "0")}m`;
  }
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function tableRow(cells: readonly string[]): string {
  return `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`;
}

export function renderDataTable(
  id: string,
  headers: readonly string[],
  rows: readonly string[],
  tall = false,
): string {
  const boxClass = tall ? "scroll-box scroll-box-tall" : "scroll-box";
  const headHtml = headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("");
  return `<div class="${boxClass}"><table class="data-table" id="${id}"><thead><tr>${headHtml}</tr></thead><tbody>${rows.join("\n")}</tbody></table></div>`;
}

export function renderPanel(
  title: string,
  subtitle: string,
  body: string,
  options?: { readonly id?: string; readonly headExtra?: string },
): string {
  const idAttr = options?.id ? ` id="${escapeHtml(options.id)}"` : "";
  const extra = options?.headExtra ?? "";
  return `<article class="panel"${idAttr}><div class="panel-head"><div><h3>${escapeHtml(title)}</h3><p class="muted">${escapeHtml(subtitle)}</p></div>${extra}</div>${body}</article>`;
}

export function renderMetricBars(
  id: string,
  rows: ReadonlyArray<{
    readonly label: string;
    readonly metric: number;
    readonly valueText: string;
    readonly tip: string;
  }>,
  options: { readonly emptyMessage: string; readonly secondary?: boolean },
): string {
  if (rows.length === 0) {
    return `<p class="muted" id="${escapeHtml(id)}">${escapeHtml(options.emptyMessage)}</p>`;
  }
  const maxVal = Math.max(0.0001, ...rows.map((row) => row.metric));
  const fillClass = options.secondary ? "bar-fill-test" : "bar-fill";
  const items = rows
    .map((row) => {
      const pct = Math.max(0, Math.min(100, (row.metric / maxVal) * 100));
      return `<div class="bar-row" tabindex="0" aria-label="${escapeHtml(row.tip)}"><div class="bar-meta"><span class="bar-name">${escapeHtml(row.label)}</span><span class="bar-num">${escapeHtml(row.valueText)}</span></div><div class="bar-track"><span class="${fillClass}" style="width:${pct.toFixed(2)}%"></span></div></div>`;
    })
    .join("\n");
  return `<div id="${escapeHtml(id)}">${items}</div>`;
}

export function renderTwoColPanel(input: {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly left: string;
  readonly right: string;
}): string {
  return renderPanel(
    input.title,
    input.subtitle,
    `<div class="two-col-charts">\n${input.left}\n${input.right}\n</div>`,
    { id: input.id },
  );
}
