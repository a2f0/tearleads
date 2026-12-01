/**
 * Renders the Performance Epochs view:
 * - Epoch scope selector (All Epochs, Epoch 4, Epoch 3, Epoch 2) via CSS radios
 * - Headline KPI cards with sparklines
 * - GitHub-grid-inspired Step-Delta Heatmap Matrix
 * - Dimension filter pills + interactive SVG small-multiple trend grid
 * - Checkpoint Inspector with commit/PR/issue links, notes, and hotspot bars
 */

import {
  DIMENSION_ORDER,
  METRIC_SPECS,
  type MetricSpec,
} from "./epochDescriptors";
import {
  computeCheckpointDelta,
  type EpochCheckpoint,
  type EpochLedger,
  summarizeMetricSpan,
} from "./epochs";
import { renderMetricTrendSvg, renderSparklineSvg } from "./svgCharts";
import {
  escapeHtml,
  formatAgentEffort,
  formatIsoDate,
  formatMetricValue,
  formatNumber,
  formatSignedPercent,
  GITHUB_REPO_URL,
} from "./web";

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

function renderHeadlineCards(scope: EpochScope): string {
  const headlineSpecs = METRIC_SPECS.filter((spec) => spec.headline);
  const cards = headlineSpecs.flatMap((spec) => {
    const span = summarizeMetricSpan(spec, scope.checkpoints);
    if (!span.first || !span.last) return [];
    const pctText =
      span.delta.pct !== undefined
        ? formatSignedPercent(span.delta.pct)
        : "baseline";
    const badgeClass =
      span.delta.verdict === "improved"
        ? "badge-good"
        : span.delta.verdict === "regressed"
          ? "badge-bad"
          : "badge-neutral";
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
    const pctText =
      span.delta.pct !== undefined
        ? formatSignedPercent(span.delta.pct)
        : "baseline";
    const badgeClass =
      span.delta.verdict === "improved"
        ? "badge-good"
        : span.delta.verdict === "regressed"
          ? "badge-bad"
          : "badge-neutral";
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

function renderHotspotBars(
  title: string,
  items: readonly {
    readonly label: string;
    readonly value: number;
    readonly detail: string;
  }[],
): string {
  if (items.length === 0) {
    return `<div class="hotspot-col"><h4>${escapeHtml(title)}</h4><p class="muted">No breakdown recorded on this checkpoint.</p></div>`;
  }
  const maxVal = Math.max(1, ...items.map((item) => item.value));
  const rows = items
    .map((item) => {
      const pct = Math.max(2, Math.round((item.value / maxVal) * 100));
      return [
        `<div class="bar-row" tabindex="0" aria-label="${escapeHtml(`${item.label}: ${item.detail}`)}">`,
        `<div class="bar-meta"><code class="bar-name">${escapeHtml(item.label)}</code><span class="bar-num">${escapeHtml(item.detail)}</span></div>`,
        `<div class="bar-track"><span class="bar-fill" style="width:${pct}%"></span></div>`,
        `</div>`,
      ].join("");
    })
    .join("");
  return `<div class="hotspot-col"><h4>${escapeHtml(title)}</h4>${rows}</div>`;
}

function formatAgentBadge(
  agent: string | undefined,
  effort: string | undefined,
): string {
  const label = formatAgentEffort(agent, effort);
  return label
    ? ` · <span class="badge badge-neutral">${escapeHtml(label)}</span>`
    : "";
}

function renderCheckpointInspector(
  latest: EpochCheckpoint | undefined,
): string {
  if (!latest) return "";
  const prLink = latest.pr
    ? `<a href="${GITHUB_REPO_URL}/pull/${latest.pr}">PR #${latest.pr}</a>`
    : `<span class="muted">unlinked PR</span>`;
  const commitLink = `<a href="${GITHUB_REPO_URL}/commit/${escapeHtml(latest.revision)}"><code>${escapeHtml(latest.revision.slice(0, 9))}</code></a>`;
  const issuesLinks = latest.issues
    .map((num) => `<a href="${GITHUB_REPO_URL}/issues/${num}">#${num}</a>`)
    .join(", ");
  const agentBadge = formatAgentBadge(latest.agent, latest.effort);
  const apiBars = renderHotspotBars(
    "Top API routes (SQL statements)",
    latest.topApiRoutes.map((r) => ({
      label: r.route,
      value: r.statements,
      detail: `${formatNumber(r.statements)} stmts · ${formatNumber(r.requests)} reqs`,
    })),
  );
  const sqlBars = renderHotspotBars(
    "Top client SQLite queries",
    latest.topClientQueries.map((q) => ({
      label: q.sql.length > 74 ? `${q.sql.slice(0, 73)}…` : q.sql,
      value: q.count,
      detail: `${formatNumber(q.count)} runs · ${q.durationMs.toFixed(1)} ms`,
    })),
  );
  return [
    `<section class="panel inspector" id="cp-inspector" data-active-cp="${escapeHtml(latest.key)}">`,
    `<div class="panel-head"><div><h3>Checkpoint inspector · <span id="insp-id">${escapeHtml(latest.shortName)}</span></h3>`,
    `<p class="insp-title" id="insp-label">${escapeHtml(latest.label)}</p></div>`,
    `<div class="insp-meta" id="insp-meta">${prLink} · ${commitLink} · <span>${escapeHtml(formatIsoDate(latest.recordedAt))}</span>${issuesLinks ? ` · ${issuesLinks}` : ""}${agentBadge}</div></div>`,
    `<p class="insp-notes" id="insp-notes">${escapeHtml(latest.notes ?? "No notes recorded for this checkpoint.")}</p>`,
    `<div class="hotspot-grid" id="insp-hotspots">${apiBars}${sqlBars}</div>`,
    `</section>`,
  ].join("\n");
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

export function buildEpochClientPayload(ledger: EpochLedger): unknown {
  return Object.fromEntries(
    ledger.checkpoints.map((cp) => [
      cp.key,
      {
        shortName: cp.shortName,
        label: cp.label,
        recordedAt: formatIsoDate(cp.recordedAt),
        revision: cp.revision,
        pr: cp.pr ?? null,
        issues: cp.issues,
        notes: cp.notes ?? "No notes recorded for this checkpoint.",
        agent: cp.agent ?? null,
        effort: cp.effort ?? null,
        agentLabel: formatAgentEffort(cp.agent, cp.effort) ?? null,
        topApiRoutes: cp.topApiRoutes,
        topClientQueries: cp.topClientQueries,
      },
    ]),
  );
}

export function renderEpochsView(ledger: EpochLedger): {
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
        `</div>`,
      ].join("\n"),
    )
    .join("\n");

  const html = [
    `<div class="section-epochs">`,
    `<nav class="scope-bar" aria-label="Performance epoch scope">${nav}</nav>`,
    renderDimensionFilters(),
    panes,
    renderCheckpointInspector(ledger.checkpoints.at(-1)),
    `</div>`,
  ].join("\n");

  return { radios, html, scopes };
}
