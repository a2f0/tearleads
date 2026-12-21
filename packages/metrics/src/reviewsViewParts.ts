/**
 * Small HTML building blocks shared by the Agent Reviews tab renderers.
 */

import { formatReviewDuration } from "./reviewsExplorer";
import { escapeHtml, formatNumber } from "./web";

export function formatRate(numerator: number, denominator: number): string {
  if (denominator === 0) return "n/a";
  const pct = Math.round((numerator / denominator) * 1000) / 10;
  return `${formatNumber(numerator)}/${formatNumber(denominator)} (${pct}%)`;
}

/** Run durations: the explorer's formatter, so the page has one copy. */
export function formatDuration(ms: number | null): string {
  return formatReviewDuration(ms);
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
): string {
  return `<article class="panel"><div class="panel-head"><div><h3>${escapeHtml(title)}</h3><p class="muted">${escapeHtml(subtitle)}</p></div></div>${body}</article>`;
}
