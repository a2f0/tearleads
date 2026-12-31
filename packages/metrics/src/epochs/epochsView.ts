/**
 * Renders the Performance Epochs view:
 * - Epoch scope selector (All Epochs, Epoch 4, Epoch 3, Epoch 2) via CSS radios
 * - Headline KPI cards with sparklines
 * - GitHub-grid-inspired Step-Delta Heatmap Matrix
 * - Dimension filter pills + interactive SVG small-multiple trend grid
 * - Wire-waste breakdown and top API DB hotspots across checkpoints
 * - Checkpoint Inspector (see `checkpointInspector.ts`)
 */

import { renderCheckpointInspector } from "../checkpoints/checkpointInspector";
import type { NightlyProbesHistory } from "../probes/nightlyProbesTypes";
import { renderNightlyProbesSection } from "../probes/nightlyProbesView";
import { renderMetricTrendSvg, renderSparklineSvg } from "../svgCharts";
import { escapeHtml, formatMetricValue, formatSignedPercent } from "../web";
import {
  DIMENSION_ORDER,
  METRIC_SPECS,
  type MetricSpec,
} from "./epochDescriptors";
import { renderApiHotspotTrends, renderWireWastePanel } from "./epochHotspots";
import {
  computeCheckpointDelta,
  type EpochCheckpoint,
  type EpochLedger,
  summarizeMetricSpan,
} from "./epochs";

export interface EpochScope {
  readonly id: string;
  readonly label: string;
  readonly subtitle: string;
  readonly checkpoints: readonly EpochCheckpoint[];
}

function buildEpochScopes(ledger: EpochLedger): EpochScope[] {
  const scopes: EpochScope[] = [
    {
      id: "all",
      label: "All Epochs",
      subtitle: `${ledger.checkpoints.length} checkpoints across ${ledger.epochs.length} epochs`,
      checkpoints: ledger.checkpoints,
    },
  ];
  for (const group of [...ledger.epochs].reverse()) {
    scopes.push({
      id: `epoch-${group.epoch}`,
      label: `Epoch ${group.epoch}`,
      subtitle: `${group.checkpoints.length} checkpoints · ${group.status}`,
      checkpoints: group.checkpoints,
    });
  }
  return scopes;
}

function formatDeltaBadge(delta: {
  readonly pct?: number | undefined;
  readonly verdict: string;
}): { readonly pctText: string; readonly badgeClass: string } {
  const pctText =
    delta.pct !== undefined ? formatSignedPercent(delta.pct) : "baseline";
  const badgeClass =
    delta.verdict === "improved"
      ? "badge-good"
      : delta.verdict === "regressed"
        ? "badge-bad"
        : "badge-neutral";
  return { pctText, badgeClass };
}

function renderHeadlineCards(scope: EpochScope): string {
  const headlineSpecs = METRIC_SPECS.filter((spec) => spec.headline);
  const cards = headlineSpecs.flatMap((spec) => {
    const span = summarizeMetricSpan(spec, scope.checkpoints);
    if (!span.first || !span.last) return [];
    const { pctText, badgeClass } = formatDeltaBadge(span.delta);
    const spark = renderSparklineSvg(span.points, span.delta.verdict);
    return [
      `<article class="kpi-card">`,
      `<div class="kpi-head"><span class="kpi-dim">${escapeHtml(spec.dimension)}</span><span class="badge ${badgeClass}">${escapeHtml(pctText)}</span></div>`,
      `<div class="kpi-label">${escapeHtml(spec.shortLabel)}</div>`,
      `<div class="kpi-row"><strong class="kpi-val">${escapeHtml(formatMetricValue(span.last.value, spec.unit))}</strong>${spark}</div>`,
      `<div class="kpi-sub">from ${escapeHtml(formatMetricValue(span.first.value, spec.unit))} (${escapeHtml(span.first.checkpoint.shortName)})</div>`,
      `</article>`,
    ];
  });
  return `<div class="kpi-grid">${cards.join("")}</div>`;
}

function heatmapCellClass(verdict: string, level: number): string {
  if (verdict === "missing") return "hm-cell hm-missing";
  if (verdict === "baseline") return "hm-cell hm-base";
  if (level > 0) return `hm-cell hm-good-${level}`;
  if (level < 0) return `hm-cell hm-bad-${Math.abs(level)}`;
  return "hm-cell hm-neutral";
}

function renderHeatmapRow(
  spec: MetricSpec,
  checkpoints: readonly EpochCheckpoint[],
  rowIndex: number,
): string {
  const cells = checkpoints.map((cp, colIndex) => {
    const prev = colIndex > 0 ? checkpoints[colIndex - 1] : undefined;
    const after = cp.values[spec.key];
    const step = computeCheckpointDelta(spec, prev, cp);
    const valText =
      after === undefined ? "n/a" : formatMetricValue(after, spec.unit);
    const deltaPart =
      step.pct !== undefined ? ` (${formatSignedPercent(step.pct)})` : "";
    const prPart = cp.pr ? ` · PR #${cp.pr}` : "";
    const tip = `${cp.shortName}${prPart} — ${spec.label}: ${valText}${deltaPart} [${step.verdict}]`;
    const cls = heatmapCellClass(step.verdict, step.level);
    const tabindex =
      rowIndex === 0 && colIndex === checkpoints.length - 1 ? "0" : "-1";
    return `<td class="${cls}" data-cp="${escapeHtml(cp.key)}" data-metric="${escapeHtml(spec.key)}" aria-label="${escapeHtml(tip)}" tabindex="${tabindex}"></td>`;
  });
  return `<tr data-dim="${escapeHtml(spec.dimension)}"><th scope="row" class="hm-row-label" title="${escapeHtml(spec.label)}"><span class="hm-dim">${escapeHtml(spec.dimension)}</span> ${escapeHtml(spec.shortLabel)}</th>${cells.join("")}</tr>`;
}

function renderStepHeatmap(scope: EpochScope): string {
  const activeSpecs = METRIC_SPECS.filter((spec) =>
    scope.checkpoints.some((cp) => cp.values[spec.key] !== undefined),
  );
  const colHeaders = scope.checkpoints
    .map(
      (cp) =>
        `<th scope="col" class="hm-col-head" title="${escapeHtml(`${cp.shortName}: ${cp.label}`)}"><button type="button" class="cp-chip" data-select-cp="${escapeHtml(cp.key)}">${escapeHtml(cp.shortName)}</button></th>`,
    )
    .join("");
  const rows = activeSpecs
    .map((spec, idx) => renderHeatmapRow(spec, scope.checkpoints, idx))
    .join("\n");
  const legendSquares = [
    '<span class="hm-swatch hm-bad-3"></span>',
    '<span class="hm-swatch hm-bad-2"></span>',
    '<span class="hm-swatch hm-bad-1"></span>',
    '<span class="hm-swatch hm-neutral"></span>',
    '<span class="hm-swatch hm-good-1"></span>',
    '<span class="hm-swatch hm-good-2"></span>',
    '<span class="hm-swatch hm-good-3"></span>',
    '<span class="hm-swatch hm-good-4"></span>',
  ].join("");

  return [
    `<section class="panel">`,
    `<div class="panel-head"><div><h3>Checkpoint step-delta matrix</h3><p class="muted">Each square compares a checkpoint against the previous measurement. Green improves; red regresses or records a tradeoff.</p></div>`,
    `<div class="hm-legend" aria-hidden="true"><span>Regressed</span>${legendSquares}<span>Improved</span></div></div>`,
    `<div class="scroll-box"><table class="heatmap" role="grid" aria-readonly="true" aria-label="Performance step deltas for ${escapeHtml(scope.label)}">`,
    `<thead><tr><th class="hm-corner">Metric</th>${colHeaders}</tr></thead>`,
    `<tbody>${rows}</tbody>`,
    `</table></div>`,
    `</section>`,
  ].join("\n");
}

function renderTrendGrid(scope: EpochScope): string {
  const cards = METRIC_SPECS.flatMap((spec) => {
    const span = summarizeMetricSpan(spec, scope.checkpoints);
    if (!span.first || !span.last) return [];
    const { pctText, badgeClass } = formatDeltaBadge(span.delta);
    const svg = renderMetricTrendSvg(
      spec,
      scope.checkpoints,
      span.delta.verdict,
    );
    return [
      `<article class="chart-card" data-dim="${escapeHtml(spec.dimension)}" data-metric="${escapeHtml(spec.key)}">`,
      `<div class="chart-head"><div><span class="chart-dim">${escapeHtml(spec.dimension)}</span><h4>${escapeHtml(spec.label)}</h4></div><span class="badge ${badgeClass}">${escapeHtml(pctText)}</span></div>`,
      `<div class="chart-stat"><span>${escapeHtml(formatMetricValue(span.first.value, spec.unit))}</span><span class="arrow">→</span><strong>${escapeHtml(formatMetricValue(span.last.value, spec.unit))}</strong></div>`,
      svg,
      `</article>`,
    ];
  });
  return `<div class="chart-grid">${cards.join("\n")}</div>`;
}

function renderDimensionFilters(): string {
  const pills = DIMENSION_ORDER.map(
    (dim) =>
      `<label class="pill"><input type="checkbox" name="dim" value="${escapeHtml(dim)}" autocomplete="off" checked><span>${escapeHtml(dim)}</span></label>`,
  ).join("\n");
  return [
    `<fieldset class="filters" id="dim-filters" hidden>`,
    `<legend>Dimensions</legend>`,
    `<div class="filter-bar"><span id="dim-summary" aria-live="polite">All ${DIMENSION_ORDER.length} dimensions</span>`,
    `<button type="button" data-dim-choose="all">All</button>`,
    `<button type="button" data-dim-choose="none">None</button></div>`,
    `<div class="pill-list">${pills}</div>`,
    `</fieldset>`,
  ].join("\n");
}

export function renderEpochsView(
  ledger: EpochLedger,
  nightlyProbes?: NightlyProbesHistory,
): {
  readonly radios: string;
  readonly html: string;
  readonly scopes: readonly EpochScope[];
} {
  const scopes = buildEpochScopes(ledger);
  const radios = scopes
    .map(
      (scope, idx) =>
        `<input type="radio" class="scope-radio" name="epoch-scope" id="scope-${escapeHtml(scope.id)}"${idx === 0 ? " checked" : ""}>`,
    )
    .join("\n");
  const nav = scopes
    .map(
      (scope) =>
        `<label for="scope-${escapeHtml(scope.id)}" class="scope-tab"><span>${escapeHtml(scope.label)}</span><small>${escapeHtml(scope.subtitle)}</small></label>`,
    )
    .join("\n");
  const panes = scopes
    .map((scope) =>
      [
        `<div class="scope-pane scope-${escapeHtml(scope.id)}" data-scope="${escapeHtml(scope.id)}">`,
        renderHeadlineCards(scope),
        renderStepHeatmap(scope),
        renderTrendGrid(scope),
        renderWireWastePanel(scope.checkpoints),
        renderApiHotspotTrends(scope.checkpoints),
        `</div>`,
      ].join("\n"),
    )
    .join("\n");

  const html = [
    `<div class="section-epochs">`,
    `<nav class="scope-bar" aria-label="Performance epoch scope">${nav}</nav>`,
    renderDimensionFilters(),
    panes,
    renderCheckpointInspector(ledger.checkpoints),
    ...(nightlyProbes ? [renderNightlyProbesSection(nightlyProbes)] : []),
    `</div>`,
  ].join("\n");

  return { radios, html, scopes };
}
