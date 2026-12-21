/**
 * Languages over time for the Codebase Lines tab: groups each commit day's
 * `tokei` language tuples into a few highlighted languages plus Other, and
 * draws their share of all code lines as a stacked SVG area chart.
 */

import type { CodebaseDaySnapshot } from "./codebaseLines";
import { renderMilestoneMarkersSvg, type UnifiedMilestone } from "./milestones";
import { escapeHtml, formatIsoDate, formatNumber } from "./web";

interface LanguageGroup {
  readonly name: string;
  /** `tokei` language names counted under this group. */
  readonly members: readonly string[];
  readonly color: string;
}

/**
 * Highlighted languages, bottom of the stack first. `tokei` has no TLA+
 * definition, so `.tla` specs are not counted and the TLA+ series stays empty
 * until the collector measures them; TLC `.cfg` files count as `Forge Config`
 * under Other.
 */
const LANGUAGE_GROUPS: readonly LanguageGroup[] = [
  { name: "TypeScript", members: ["TypeScript", "TSX"], color: "#3178c6" },
  { name: "Rust", members: ["Rust"], color: "#e0703a" },
  { name: "TLA+", members: ["TLA+", "TLA"], color: "#9a6ee0" },
  { name: "Lean", members: ["Lean"], color: "#2a9d8f" },
  { name: "SQL", members: ["SQL"], color: "#d9a520" },
  { name: "Shell", members: ["Shell"], color: "#6fbf4a" },
];

const OTHER_NAME = "Other";
const OTHER_COLOR = "#8b949e";

export interface LanguageSeries {
  readonly name: string;
  readonly color: string;
  /** Source plus test code lines per day. */
  readonly lines: readonly number[];
  /** Share of all code lines per day, in percent. */
  readonly shares: readonly number[];
}

export interface LanguageMix {
  readonly dates: readonly string[];
  readonly totals: readonly number[];
  /** Highlighted languages with any code, then Other, bottom of the stack first. */
  readonly series: readonly LanguageSeries[];
  /** Highlighted languages with no code on any day. */
  readonly undetected: readonly string[];
}

function groupOf(language: string): string {
  const group = LANGUAGE_GROUPS.find((item) => item.members.includes(language));
  return group ? group.name : OTHER_NAME;
}

function dayLinesByGroup(day: CodebaseDaySnapshot): Map<string, number> {
  const lines = new Map<string, number>();
  for (const [language, tuple] of Object.entries(day.languages)) {
    const name = groupOf(language);
    lines.set(name, (lines.get(name) ?? 0) + tuple[1] + tuple[3]);
  }
  return lines;
}

function toShare(value: number, total: number): number {
  return total === 0 ? 0 : (value / total) * 100;
}

export function buildLanguageMix(
  days: readonly CodebaseDaySnapshot[],
): LanguageMix {
  const perDay = days.map(dayLinesByGroup);
  const totals = perDay.map((lines) =>
    [...lines.values()].reduce((sum, value) => sum + value, 0),
  );
  const groups = [
    ...LANGUAGE_GROUPS,
    { name: OTHER_NAME, members: [], color: OTHER_COLOR },
  ];
  const series: LanguageSeries[] = [];
  const undetected: string[] = [];
  for (const group of groups) {
    const lines = perDay.map((day) => day.get(group.name) ?? 0);
    if (lines.every((value) => value === 0)) {
      if (group.name !== OTHER_NAME) undetected.push(group.name);
      continue;
    }
    series.push({
      name: group.name,
      color: group.color,
      lines,
      shares: lines.map((value, index) => toShare(value, totals[index] ?? 0)),
    });
  }
  return { dates: days.map((day) => day.date), totals, series, undetected };
}

const WIDTH = 760;
const HEIGHT = 220;
const PAD_X = 10;
const PAD_TOP = 14;
const PAD_BOTTOM = 26;
const INNER_W = WIDTH - PAD_X * 2;
const INNER_H = HEIGHT - PAD_TOP - PAD_BOTTOM;

function xAt(index: number, count: number): number {
  return PAD_X + (index / Math.max(1, count - 1)) * INNER_W;
}

function yAt(pct: number): number {
  return PAD_TOP + INNER_H * (1 - Math.min(100, Math.max(0, pct)) / 100);
}

/** One closed band between the running share below a series and above it. */
function bandPath(lower: readonly number[], upper: readonly number[]): string {
  const count = upper.length;
  const top = upper.map(
    (pct, index) =>
      `${index === 0 ? "M" : "L"}${xAt(index, count).toFixed(1)},${yAt(pct).toFixed(1)}`,
  );
  const bottom = lower
    .map(
      (pct, index) => `L${xAt(index, count).toFixed(1)},${yAt(pct).toFixed(1)}`,
    )
    .reverse();
  return `${[...top, ...bottom].join(" ")} Z`;
}

function formatShare(pct: number): string {
  return `${pct.toFixed(1)}%`;
}

function dayTip(mix: LanguageMix, index: number): string {
  const parts = [...mix.series]
    .reverse()
    .map(
      (item) =>
        `${item.name} ${formatShare(item.shares[index] ?? 0)} (${formatNumber(item.lines[index] ?? 0)})`,
    );
  return `${formatIsoDate(mix.dates[index] ?? "")} — ${parts.join(", ")}`;
}

function renderHitPoints(mix: LanguageMix): string {
  const count = mix.dates.length;
  const step = Math.max(1, Math.floor(count / 28));
  const indices: number[] = [];
  for (let index = 0; index < count; index += step) indices.push(index);
  if (indices.at(-1) !== count - 1) indices.push(count - 1);
  const baseY = (PAD_TOP + INNER_H).toFixed(1);
  return indices
    .map(
      (index, pos) =>
        `<circle class="pt" cx="${xAt(index, count).toFixed(1)}" cy="${baseY}" r="3.4" fill="var(--ink-2)" stroke="var(--surface)" stroke-width="1.5" tabindex="${pos === indices.length - 1 ? "0" : "-1"}" data-day-index="${index}" aria-label="${escapeHtml(dayTip(mix, index))}" />`,
    )
    .join("");
}

/** Stacked 100% area chart of each series' share of all code lines. */
export function renderLanguageMixSvg(
  mix: LanguageMix,
  milestones?: readonly UnifiedMilestone[],
): string {
  if (mix.dates.length < 2 || mix.series.length === 0) return "";
  let lower: readonly number[] = mix.dates.map(() => 0);
  const bands = mix.series.map((item) => {
    const upper = lower.map((pct, index) => pct + (item.shares[index] ?? 0));
    const path = bandPath(lower, upper);
    lower = upper;
    return `<path d="${path}" fill="${item.color}" fill-opacity="0.82" data-language="${escapeHtml(item.name)}"><title>${escapeHtml(item.name)}</title></path>`;
  });
  const first = mix.dates[0] ?? "";
  const last = mix.dates.at(-1) ?? "";
  const midY = yAt(50).toFixed(1);
  const milestoneOverlay = renderMilestoneMarkersSvg(mix.dates, milestones, {
    padLeft: PAD_X,
    padTop: PAD_TOP,
    innerW: INNER_W,
    innerH: INNER_H,
  });
  return [
    `<svg class="cb-svg" id="cb-chart-languages" viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" aria-label="Share of code lines by language over time">`,
    ...bands,
    `<line x1="${PAD_X}" y1="${midY}" x2="${PAD_X + INNER_W}" y2="${midY}" stroke="var(--surface)" stroke-opacity="0.6" stroke-dasharray="2 3" />`,
    milestoneOverlay,
    `<g class="cb-points">${renderHitPoints(mix)}</g>`,
    `<text x="${PAD_X}" y="${HEIGHT - 6}" class="svg-axis">${escapeHtml(formatIsoDate(first))}</text>`,
    `<text x="${WIDTH - PAD_X}" y="${HEIGHT - 6}" text-anchor="end" class="svg-axis">${escapeHtml(formatIsoDate(last))}</text>`,
    `<text x="${WIDTH - PAD_X}" y="${PAD_TOP - 3}" text-anchor="end" class="svg-axis">100%</text>`,
    `<text x="${PAD_X + 2}" y="${Number(midY) - 4}" class="svg-axis" stroke="var(--surface)" stroke-width="3" paint-order="stroke">50%</text>`,
    "</svg>",
  ].join("");
}

function renderKey(mix: LanguageMix): string {
  const last = mix.dates.length - 1;
  const entries = [...mix.series]
    .reverse()
    .map(
      (item) =>
        `<li><svg class="cb-key-swatch" viewBox="0 0 22 6" aria-hidden="true"><rect x="1" y="0" width="20" height="6" rx="2" fill="${item.color}" /></svg>${escapeHtml(`${item.name} ${formatShare(item.shares[last] ?? 0)}`)}</li>`,
    )
    .join("");
  return `<ul class="cb-key">${entries}</ul>`;
}

/** How far back the table compares each language's share, in commit days. */
const SHARE_LOOKBACK_DAYS = 30;

function renderShareTable(mix: LanguageMix): string {
  const last = mix.dates.length - 1;
  const earlier = Math.max(0, last - SHARE_LOOKBACK_DAYS);
  const rows = [...mix.series]
    .reverse()
    .map((item) => {
      const now = item.shares[last] ?? 0;
      const then = item.shares[earlier] ?? 0;
      const change = Math.abs(now - then) < 0.05 ? 0 : now - then;
      const sign = change > 0 ? "+" : "";
      return `<tr><td>${escapeHtml(item.name)}</td><td class="num">${escapeHtml(formatNumber(item.lines[last] ?? 0))}</td><td class="num">${escapeHtml(formatShare(then))}</td><td class="num">${escapeHtml(formatShare(now))}</td><td class="num">${escapeHtml(`${sign}${change.toFixed(1)} pts`)}</td></tr>`;
    })
    .join("");
  const since = formatIsoDate(mix.dates[earlier] ?? "");
  return `<div class="scroll-box"><table class="data-table" id="cb-language-shares"><thead><tr><th>Language</th><th class="num">Code lines</th><th class="num">Share ${escapeHtml(since)}</th><th class="num">Share now</th><th class="num">Change</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

export function renderLanguagesOverTime(
  days: readonly CodebaseDaySnapshot[],
  milestones?: readonly UnifiedMilestone[],
): string {
  const mix = buildLanguageMix(days);
  if (mix.series.length === 0) return "";
  const undetected =
    mix.undetected.length > 0
      ? ` No lines recorded for ${escapeHtml(mix.undetected.join(", "))}.`
      : "";
  const tla = mix.undetected.includes("TLA+")
    ? " <code>tokei</code> has no TLA+ definition, so <code>.tla</code> specs are not counted."
    : "";
  return [
    `<section class="panel" id="cb-languages-over-time"><div class="panel-head"><div><h3>Languages over time</h3><p class="muted">Share of all code lines (source + test) per commit day; TypeScript includes TSX, every other language is grouped as Other, and the module filters do not apply.${undetected}${tla}</p></div>${renderKey(mix)}</div>`,
    renderLanguageMixSvg(mix, milestones),
    renderShareTable(mix),
    `</section>`,
  ].join("\n");
}
