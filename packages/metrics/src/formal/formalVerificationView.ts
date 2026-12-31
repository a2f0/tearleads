/**
 * Renders the Formal Verification view from
 * `packages/metrics/data/formalVerification.json`: KPI cards, the growth of
 * each verification layer, the recorded TLC runtime budget, and the latest
 * layer inventory.
 */

import { kpiCard } from "../apiSurfaceView";
import {
  renderMilestoneMarkersSvg,
  type UnifiedMilestone,
} from "../milestones";
import { buildSvgLinePath } from "../pageLogic";
import { renderCodebaseDualSvg, renderCodebaseSeriesKey } from "../svgCharts";
import {
  escapeHtml,
  formatIsoDate,
  formatNumber,
  GITHUB_REPO_URL,
} from "../web";
import type {
  FormalVerificationDay,
  FormalVerificationHistory,
} from "./formalVerification";

interface SurfaceSeries {
  readonly label: string;
  readonly color: string;
  readonly value: (day: FormalVerificationDay) => number;
}

/** Verification-surface growth series, one line each. */
const SURFACE_SERIES: readonly SurfaceSeries[] = [
  {
    label: "TLA+ models",
    color: "#9a6ee0",
    value: (day) => day.tla.registeredModels,
  },
  {
    label: "Lean theorems",
    color: "#2a9d8f",
    value: (day) => day.lean.theorems + day.lean.lemmas,
  },
  {
    label: "Kani proofs",
    color: "#e0703a",
    value: (day) => day.rust.kaniProofs,
  },
  {
    label: "Bolero targets",
    color: "#d9a520",
    value: (day) => day.rust.boleroTargets,
  },
];

const CHART_WIDTH = 760;
const CHART_HEIGHT = 210;
const PAD_X = 10;
const PAD_TOP = 18;
const PAD_BOTTOM = 26;

function formatSeconds(seconds: number): string {
  if (seconds < 60) return `${formatNumber(seconds)} s`;
  const minutes = seconds / 60;
  return `${minutes >= 10 ? Math.round(minutes) : minutes.toFixed(1)} min`;
}

function renderKpis(latest: FormalVerificationDay): string {
  const { tla, lean, rust } = latest;
  const n = formatNumber;
  const cards: readonly [string, string, string, string][] = [
    [
      "TLA+",
      "Registered TLC models",
      n(tla.registeredModels),
      `${n(tla.specs)} modules · ${n(tla.negativeControls)} negative controls`,
    ],
    [
      "Lean 4",
      "Machine-checked theorems",
      n(lean.theorems + lean.lemmas),
      `${n(lean.files)} files · ${n(lean.vectorCases)} proof vector cases`,
    ],
    [
      "Rust",
      "Kani proof harnesses",
      n(rust.kaniProofs),
      `${n(rust.boleroTargets)} Bolero targets · ${n(rust.seedCases)} corpus seeds`,
    ],
    [
      "TLC budget",
      "Recorded model-check time",
      formatSeconds(tla.modelCheckSeconds),
      `plus ${formatSeconds(tla.negativeControlSeconds)} of negative controls`,
    ],
  ];
  const html = cards.map(([dim, label, value, sub]) =>
    kpiCard({ dim, label, value, sub }),
  );
  return [`<div class="kpi-grid">`, ...html, `</div>`].join("\n");
}

function surfaceTip(day: FormalVerificationDay): string {
  const values = SURFACE_SERIES.map(
    (series) => `${series.label}: ${formatNumber(series.value(day))}`,
  ).join(", ");
  return `${formatIsoDate(day.date)} — ${values}`;
}

/** Evenly sampled hover points carrying every series' value for that day. */
function renderSurfaceHitPoints(
  days: readonly FormalVerificationDay[],
  maxValue: number,
): string {
  const innerW = CHART_WIDTH - PAD_X * 2;
  const innerH = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;
  const denom = Math.max(1, days.length - 1);
  const step = Math.max(1, Math.floor(days.length / 28));
  const indices: number[] = [];
  for (let index = 0; index < days.length; index += step) indices.push(index);
  if (indices.at(-1) !== days.length - 1) indices.push(days.length - 1);
  const top = SURFACE_SERIES[0];
  return indices
    .map((index, position) => {
      const day = days[index];
      if (!day || !top) return "";
      const x = PAD_X + (index / denom) * innerW;
      const y = PAD_TOP + innerH - (top.value(day) / maxValue) * innerH;
      return `<circle class="pt" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.4" fill="${top.color}" stroke="var(--surface)" stroke-width="1.5" tabindex="${position === indices.length - 1 ? "0" : "-1"}" aria-label="${escapeHtml(surfaceTip(day))}" />`;
    })
    .join("");
}

function axisText(
  x: number,
  y: number,
  anchor: "start" | "end",
  text: string,
): string {
  return `<text x="${x}" y="${y}" text-anchor="${anchor}" class="svg-axis">${escapeHtml(text)}</text>`;
}

function renderSurfaceChart(
  days: readonly FormalVerificationDay[],
  milestones?: readonly UnifiedMilestone[],
): string {
  const maxValue =
    Math.max(
      1,
      ...days.flatMap((day) => SURFACE_SERIES.map((s) => s.value(day))),
    ) * 1.06;
  const paths = SURFACE_SERIES.map((series) => {
    const d = buildSvgLinePath(
      days.map(series.value),
      CHART_WIDTH,
      CHART_HEIGHT,
      PAD_X,
      PAD_TOP,
      PAD_BOTTOM,
      0,
      maxValue,
    );
    return `<path d="${d}" fill="none" stroke="${series.color}" stroke-width="2" stroke-linejoin="round" />`;
  }).join("");
  const first = days[0]?.date ?? "";
  const last = days.at(-1)?.date ?? "";
  const baseY = (CHART_HEIGHT - PAD_BOTTOM).toFixed(1);
  const right = CHART_WIDTH - PAD_X;
  const milestoneOverlay = renderMilestoneMarkersSvg(
    days.map((d) => d.date),
    milestones,
    {
      padLeft: PAD_X,
      padTop: PAD_TOP,
      innerW: CHART_WIDTH - PAD_X * 2,
      innerH: CHART_HEIGHT - PAD_TOP - PAD_BOTTOM,
    },
  );
  return [
    `<svg class="cb-svg" id="formal-chart-surface" viewBox="0 0 ${CHART_WIDTH} ${CHART_HEIGHT}" role="img" aria-label="Formal verification surface over time">`,
    `<line x1="${PAD_X}" y1="${baseY}" x2="${CHART_WIDTH - PAD_X}" y2="${baseY}" stroke="var(--line)" />`,
    milestoneOverlay,
    paths,
    `<g>${renderSurfaceHitPoints(days, maxValue)}</g>`,
    axisText(PAD_X, CHART_HEIGHT - 6, "start", formatIsoDate(first)),
    axisText(right, CHART_HEIGHT - 6, "end", formatIsoDate(last)),
    axisText(right, PAD_TOP - 4, "end", formatNumber(Math.round(maxValue))),
    "</svg>",
  ].join("");
}

function renderSurfaceKey(): string {
  const items = SURFACE_SERIES.map(
    (series) =>
      `<li><svg class="cb-key-swatch" viewBox="0 0 22 6" aria-hidden="true"><line x1="1" y1="3" x2="21" y2="3" stroke="${series.color}" stroke-width="2" /></svg>${escapeHtml(series.label)}</li>`,
  ).join("");
  return `<ul class="cb-key">${items}</ul>`;
}

function renderBudgetChart(
  days: readonly FormalVerificationDay[],
  milestones?: readonly UnifiedMilestone[],
): string {
  const labels = {
    primaryLabel: "TLC model checks",
    secondaryLabel: "Negative controls",
  } as const;
  const chart = renderCodebaseDualSvg({
    id: "formal-chart-tlc",
    dates: days.map((day) => day.date),
    primary: days.map((day) => day.tla.modelCheckSeconds),
    secondary: days.map((day) => day.tla.negativeControlSeconds),
    ...labels,
    unit: "s",
    ...(milestones ? { milestones } : {}),
  });
  return `<section class="panel"><div class="panel-head"><div><h3>TLC runtime budget</h3><p class="muted">Seconds recorded for each registered model and negative control in <code>formal/tla/protocol-*-durations.txt</code>, summed per commit day.</p></div>${renderCodebaseSeriesKey(labels)}</div>${chart}</section>`;
}

/** `[layer, measure, count, source]` rows of the latest inventory. */
type InventoryRow = readonly [string, string, number, string];

function inventoryRows(day: FormalVerificationDay): readonly InventoryRow[] {
  const { tla, lean, rust } = day;
  const tlaDir = "formal/tla/";
  const leanDir = "formal/lean/";
  const crates = "packages/core/crates/";
  return [
    ["TLA+", "Modules", tla.specs, tlaDir],
    ["TLA+", "Non-blank lines", tla.lines, tlaDir],
    ["TLA+", "Registered models", tla.registeredModels, "protocol-models.txt"],
    [
      "TLA+",
      "Negative controls",
      tla.negativeControls,
      "protocol-negative-control-durations.txt",
    ],
    ["TLA+", "Abstraction-map rows", tla.abstractionMapRows, tlaDir],
    ["Lean 4", "Files", lean.files, leanDir],
    ["Lean 4", "Non-blank lines", lean.lines, leanDir],
    ["Lean 4", "Theorems", lean.theorems, leanDir],
    ["Lean 4", "Lemmas", lean.lemmas, leanDir],
    [
      "Lean 4",
      "Proof vector cases",
      lean.vectorCases,
      `${leanDir}vectors/ (${lean.vectorFiles} files)`,
    ],
    ["Rust", "Kani proof harnesses", rust.kaniProofs, crates],
    ["Rust", "Bolero fuzz targets", rust.boleroTargets, crates],
    [
      "Rust",
      "Seed corpus seeds",
      rust.seedCases,
      `${crates} (${rust.seedFiles} .hex files)`,
    ],
  ];
}

function renderInventory(day: FormalVerificationDay): string {
  const rows = inventoryRows(day)
    .map(
      ([layer, measure, value, source]) =>
        `<tr><td>${escapeHtml(layer)}</td><td>${escapeHtml(measure)}</td><td class="num">${escapeHtml(formatNumber(value))}</td><td><code>${escapeHtml(source)}</code></td></tr>`,
    )
    .join("\n");
  return `<section class="panel" id="formal-inventory"><div class="panel-head"><div><h3>Layer inventory</h3><p class="muted">Latest commit day, <a href="${GITHUB_REPO_URL}/commit/${escapeHtml(day.revision)}">${escapeHtml(formatIsoDate(day.date))}</a>.</p></div></div><div class="scroll-box"><table class="data-table"><thead><tr><th>Layer</th><th>Measure</th><th class="num">Count</th><th>Source</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

/** Hero subtitle clause; empty before any formal history is recorded. */
export function formalSubtitleClause(
  history: FormalVerificationHistory,
): string {
  const latest = history.days.at(-1);
  if (!latest) return "";
  return `formal verification (${formatNumber(latest.tla.registeredModels)} TLA+ models · ${formatNumber(latest.lean.theorems + latest.lean.lemmas)} Lean theorems · ${formatNumber(latest.rust.kaniProofs)} Kani proofs)`;
}

export function formalTabLabel(history: FormalVerificationHistory): string {
  const latest = history.days.at(-1);
  return `Formal Verification (${latest ? formatNumber(latest.tla.registeredModels) : 0} models)`;
}

function hasFormalSurface(day: FormalVerificationDay): boolean {
  return [
    ...Object.values(day.tla),
    ...Object.values(day.lean),
    ...Object.values(day.rust),
  ].some((value) => value > 0);
}

/** Days from the first one with any formal file; earlier days are all 0. */
export function fromFirstFormalDay(
  days: readonly FormalVerificationDay[],
): readonly FormalVerificationDay[] {
  const first = days.findIndex(hasFormalSurface);
  return first === -1 ? days : days.slice(first);
}

export function renderFormalVerificationView(
  history: FormalVerificationHistory,
  milestones?: readonly UnifiedMilestone[],
): string {
  const days = history.days;
  const latest = days.at(-1);
  if (!latest) {
    return `<div class="section-formal"><section class="panel"><p class="muted">No formal verification history recorded yet. Run <code>bun run metrics:formal</code>.</p></section></div>`;
  }
  const charted = fromFirstFormalDay(days);
  const since = charted[0]?.date ?? latest.date;
  return [
    `<div class="section-formal">`,
    renderKpis(latest),
    `<section class="panel"><div class="panel-head"><div><h3>Verification surface over time</h3><p class="muted">Registered TLA+ models, Lean theorems and lemmas, Kani proof harnesses, and Bolero fuzz targets on the last commit of each day since the first formal file (${escapeHtml(formatIsoDate(since))}), read statically from each historic checkout.</p></div>${renderSurfaceKey()}</div>${renderSurfaceChart(charted, milestones)}</section>`,
    renderBudgetChart(charted, milestones),
    renderInventory(latest),
    `</div>`,
  ].join("\n");
}
