import { escapeHtml } from "./web";

interface KpiCard {
  readonly dim: string;
  readonly label: string;
  readonly value: string;
  readonly sub: string;
  /** Markup shown beside `dim`. */
  readonly badge?: string;
  /** Markup shown beside the value, such as a sparkline. */
  readonly chart?: string;
  /** Element id of the value, for a script that rewrites it. */
  readonly valueId?: string;
}

/** One headline number with its caption. The texts are escaped; the markup is not. */
export function kpiCard({
  dim,
  label,
  value,
  sub,
  badge = "",
  chart = "",
  valueId,
}: KpiCard): string {
  const id = valueId === undefined ? "" : ` id="${escapeHtml(valueId)}"`;
  return [
    `<article class="kpi-card">`,
    `<div class="kpi-head"><span class="kpi-dim">${escapeHtml(dim)}</span>${badge}</div>`,
    `<div class="kpi-label">${escapeHtml(label)}</div>`,
    `<div class="kpi-row"><strong class="kpi-val"${id}>${escapeHtml(value)}</strong>${chart}</div>`,
    `<div class="kpi-sub">${escapeHtml(sub)}</div>`,
    `</article>`,
  ].join("");
}
