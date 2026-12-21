/**
 * Small HTML building blocks shared by the Agent Reviews tab renderers.
 */

import { escapeHtml, formatNumber } from "./web";

export function formatRate(numerator: number, denominator: number): string {
  if (denominator === 0) return "n/a";
  const pct = Math.round((numerator / denominator) * 1000) / 10;
  return `${formatNumber(numerator)}/${formatNumber(denominator)} (${pct}%)`;
}

export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  const totalSec = Math.round(ms / 100) / 10;
  if (totalSec < 60) return `${totalSec.toFixed(1)} s`;
  const roundedSec = Math.round(totalSec);
  const mins = Math.floor(roundedSec / 60);
  const secs = roundedSec % 60;
  return `${mins}m${String(secs).padStart(2, "0")}s`;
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
