/**
 * Renders the Checkpoint Inspector: one pane per checkpoint, rendered at build
 * time and switched by the client script, each showing the scorecard metrics
 * that moved since the previous checkpoint, the formatted notes, the
 * wire-waste fields, and the top API route and client SQLite hotspots.
 */

import type {
  CompareCheckpointRecord,
  CompareMetricSpec,
  CompareWireWasteSpec,
} from "./checkpointCompareLogic";
import { renderNotesHtml, summarizeSql } from "./checkpointText";
import { METRIC_SPECS, type MetricSpec } from "./epochDescriptors";
import {
  formatRankShift,
  readWireWaste,
  renderWireWasteChanges,
  stepRankShift,
  WIRE_WASTE_FIELDS,
} from "./epochHotspots";
import {
  computeCheckpointDelta,
  type EpochCheckpoint,
  type StepDelta,
  type StepVerdict,
} from "./epochs";
import {
  escapeHtml,
  formatAgentEffort,
  formatIsoDate,
  formatMetricValue,
  formatNumber,
  formatSignedPercent,
  GITHUB_REPO_URL,
} from "./web";

interface MetricStep {
  readonly spec: MetricSpec;
  readonly step: StepDelta;
}

const CHANGE_GROUPS: readonly {
  readonly verdict: StepVerdict;
  readonly title: string;
  readonly badge: string;
  readonly tone: string;
}[] = [
  {
    verdict: "regressed",
    title: "Regressed",
    badge: "badge-bad",
    tone: ' class="ch-bad"',
  },
  {
    verdict: "improved",
    title: "Improved",
    badge: "badge-good",
    tone: ' class="ch-good"',
  },
  { verdict: "changed", title: "Changed", badge: "badge-neutral", tone: "" },
];

function renderChangeRow({ spec, step }: MetricStep, badge: string): string {
  const before =
    step.before === undefined ? "—" : formatMetricValue(step.before, spec.unit);
  const after =
    step.after === undefined ? "—" : formatMetricValue(step.after, spec.unit);
  const pct = step.pct === undefined ? "" : formatSignedPercent(step.pct);
  return [
    `<tr>`,
    `<td class="ch-metric"><span class="ch-dim">${escapeHtml(spec.dimension)}</span>${escapeHtml(spec.label)}</td>`,
    `<td class="num">${escapeHtml(before)}</td>`,
    `<td class="ch-arrow" aria-hidden="true">→</td>`,
    `<td class="num">${escapeHtml(after)}</td>`,
    `<td class="num"><span class="badge ${badge}">${escapeHtml(pct)}</span></td>`,
    `</tr>`,
  ].join("");
}

function renderChangeSummary(
  prev: EpochCheckpoint,
  steps: readonly MetricStep[],
): string {
  const count = (verdict: StepVerdict) =>
    steps.filter((item) => item.step.verdict === verdict).length;
  const parts = [
    [count("improved"), "improved", "ch-good"],
    [count("regressed"), "regressed", "ch-bad"],
    [count("changed"), "changed", ""],
    [count("unchanged"), "unchanged", ""],
    [count("baseline"), "newly measured", ""],
  ] as const;
  const text = parts
    .filter(([n], index) => n > 0 || index === 3)
    .map(
      ([n, word, cls]) =>
        `<span${cls ? ` class="${cls}"` : ""}>${n} ${word}</span>`,
    )
    .join(" · ");
  return `<p class="ch-summary">Compared with <button type="button" class="cp-chip" data-select-cp="${escapeHtml(prev.key)}">${escapeHtml(prev.shortName)}</button>: ${text}</p>`;
}

function renderChanges(
  prev: EpochCheckpoint | undefined,
  cp: EpochCheckpoint,
): string {
  const steps = METRIC_SPECS.map((spec) => ({
    spec,
    step: computeCheckpointDelta(spec, prev, cp),
  }));
  if (!prev || !steps.some((item) => item.step.before !== undefined)) {
    return `<p class="muted">First measurement of Epoch ${cp.epoch}: later checkpoints are compared against it.</p>`;
  }
  const groups = CHANGE_GROUPS.flatMap(({ verdict, title, badge, tone }) => {
    const rows = steps
      .filter((item) => item.step.verdict === verdict)
      .sort(
        (left, right) =>
          Math.abs(right.step.pct ?? 0) - Math.abs(left.step.pct ?? 0),
      );
    if (rows.length === 0) return [];
    return [
      `<tbody><tr class="ch-group"><th colspan="5" scope="rowgroup"${tone}>${escapeHtml(title)} · ${rows.length}</th></tr>`,
      rows.map((row) => renderChangeRow(row, badge)).join(""),
      `</tbody>`,
    ];
  });
  const table =
    groups.length === 0
      ? `<p class="muted">No scorecard metric moved past its noise threshold.</p>`
      : [
          `<div class="scroll-box"><table class="change-table">`,
          `<thead><tr><th scope="col">Metric</th><th scope="col" class="num">Before</th><th aria-hidden="true"></th><th scope="col" class="num">After</th><th scope="col" class="num">Change</th></tr></thead>`,
          ...groups,
          `</table></div>`,
        ].join("");
  return renderChangeSummary(prev, steps) + table;
}

interface HotspotItem {
  readonly label: string;
  readonly code?: string;
  readonly value: number;
  readonly detail: string;
}

function renderHotspotBars(
  title: string,
  items: readonly HotspotItem[],
): string {
  if (items.length === 0) {
    return `<div class="hotspot-col"><h4>${escapeHtml(title)}</h4><p class="muted">No breakdown recorded on this checkpoint.</p></div>`;
  }
  const maxVal = Math.max(1, ...items.map((item) => item.value));
  const rows = items
    .map((item) => {
      const pct = Math.max(2, Math.round((item.value / maxVal) * 100));
      const code = item.code
        ? `<code class="bar-sql">${escapeHtml(item.code)}</code>`
        : "";
      return [
        `<div class="bar-row" tabindex="0" aria-label="${escapeHtml(`${item.label}: ${item.detail}`)}">`,
        `<div class="bar-meta"><code class="bar-name">${escapeHtml(item.label)}</code><span class="bar-num">${escapeHtml(item.detail)}</span></div>`,
        code,
        `<div class="bar-track"><span class="bar-fill" style="width:${pct}%"></span></div>`,
        `</div>`,
      ].join("");
    })
    .join("");
  return `<div class="hotspot-col"><h4>${escapeHtml(title)}</h4>${rows}</div>`;
}

function routeDetail(
  prev: EpochCheckpoint | undefined,
  cp: EpochCheckpoint,
  route: EpochCheckpoint["topApiRoutes"][number],
): string {
  const shift = stepRankShift(prev, cp, route.route);
  const shiftText = shift ? ` · rank ${formatRankShift(shift)}` : "";
  return `${formatNumber(route.statements)} stmts · ${formatNumber(route.requests)} reqs · ${formatNumber(route.lockHoldStatements)} lock-hold${shiftText}`;
}

function renderHotspots(
  prev: EpochCheckpoint | undefined,
  cp: EpochCheckpoint,
): string {
  const apiBars = renderHotspotBars(
    "Top API routes (SQL statements)",
    cp.topApiRoutes.map((r) => ({
      label: r.route,
      value: r.statements,
      detail: routeDetail(prev, cp, r),
    })),
  );
  const sqlBars = renderHotspotBars(
    "Top client SQLite queries",
    cp.topClientQueries.map((q) => {
      const { table, text } = summarizeSql(q.sql);
      return {
        label: table ?? text,
        ...(table ? { code: text } : {}),
        value: q.count,
        detail: `${formatNumber(q.count)} runs · ${q.durationMs.toFixed(1)} ms`,
      };
    }),
  );
  return `<div class="hotspot-grid">${apiBars}${sqlBars}</div>`;
}

function renderMeta(cp: EpochCheckpoint): string {
  const prLink = cp.pr
    ? `<a href="${GITHUB_REPO_URL}/pull/${cp.pr}">PR #${cp.pr}</a>`
    : `<span class="muted">unlinked PR</span>`;
  const commitLink = `<a href="${GITHUB_REPO_URL}/commit/${escapeHtml(cp.revision)}"><code>${escapeHtml(cp.revision.slice(0, 9))}</code></a>`;
  const issuesLinks = cp.issues
    .map((num) => `<a href="${GITHUB_REPO_URL}/issues/${num}">#${num}</a>`)
    .join(", ");
  const agentLabel = formatAgentEffort(cp.agent, cp.effort);
  const agentBadge = agentLabel
    ? ` · <span class="badge badge-neutral">${escapeHtml(agentLabel)}</span>`
    : "";
  return `<div class="insp-meta">${prLink} · ${commitLink} · <span>${escapeHtml(formatIsoDate(cp.recordedAt))}</span>${issuesLinks ? ` · ${issuesLinks}` : ""}${agentBadge}</div>`;
}

function renderPane(
  prev: EpochCheckpoint | undefined,
  cp: EpochCheckpoint,
  active: boolean,
): string {
  const notes = cp.notes
    ? renderNotesHtml(cp.notes)
    : `<p class="muted">No notes recorded for this checkpoint.</p>`;
  return [
    `<div class="insp-pane" data-insp-cp="${escapeHtml(cp.key)}"${active ? "" : " hidden"}>`,
    `<div class="panel-head"><div><h3>Checkpoint inspector · ${escapeHtml(cp.shortName)}</h3>`,
    `<p class="insp-title">${escapeHtml(cp.label)}</p></div>`,
    renderMeta(cp),
    `</div>`,
    `<section class="insp-section"><h4>What changed</h4>${renderChanges(prev, cp)}</section>`,
    `<section class="insp-section"><h4>Notes</h4><div class="insp-notes">${notes}</div></section>`,
    renderWireWasteChanges(prev, cp),
    renderHotspots(prev, cp),
    `</div>`,
  ].join("\n");
}

function renderCompareOptions(
  checkpoints: readonly EpochCheckpoint[],
  selectedKey: string,
): string {
  const byEpoch = new Map<number, EpochCheckpoint[]>();
  for (const cp of checkpoints) {
    const list = byEpoch.get(cp.epoch);
    if (list) list.push(cp);
    else byEpoch.set(cp.epoch, [cp]);
  }
  return [...byEpoch.entries()]
    .map(([epoch, group]) => {
      const opts = group
        .map((cp) => {
          const sel = cp.key === selectedKey ? " selected" : "";
          return `<option value="${escapeHtml(cp.key)}"${sel}>${escapeHtml(`${cp.shortName} · ${cp.label}`)}</option>`;
        })
        .join("");
      return `<optgroup label="Epoch ${epoch}">${opts}</optgroup>`;
    })
    .join("");
}

function renderCompareControls(
  checkpoints: readonly EpochCheckpoint[],
  latest: EpochCheckpoint,
): string {
  if (checkpoints.length < 2) return "";
  const prev = checkpoints[checkpoints.length - 2] ?? latest;
  return [
    `<div class="cp-compare-bar" id="cp-compare-controls" hidden>`,
    `<label for="cp-compare-a">Compare A <select id="cp-compare-a" data-compare-role="baseline">${renderCompareOptions(checkpoints, prev.key)}</select></label>`,
    `<button type="button" id="cp-compare-swap" aria-label="Swap baseline and target">⇄</button>`,
    `<label for="cp-compare-b">→ B <select id="cp-compare-b" data-compare-role="target">${renderCompareOptions(checkpoints, latest.key)}</select></label>`,
    `<button type="button" id="cp-compare-prev">Prev → Selected</button>`,
    `</div>`,
    `<div class="cp-compare-output" id="cp-compare-output" data-compare-status="static" hidden></div>`,
  ].join("\n");
}

/** Compact public numeric payload embedded for the `Compare A -> B` selector. */
export function buildCheckpointComparePayload(
  checkpoints: readonly EpochCheckpoint[],
): {
  readonly specs: readonly CompareMetricSpec[];
  readonly wireSpecs: readonly CompareWireWasteSpec[];
  readonly checkpoints: readonly CompareCheckpointRecord[];
} {
  return {
    specs: METRIC_SPECS.map(
      ({ key, dimension, label, unit, direction, noiseThresholdPct }) => ({
        key,
        dimension,
        label,
        unit,
        direction,
        noiseThresholdPct,
      }),
    ),
    wireSpecs: WIRE_WASTE_FIELDS.map(({ key, label, unit }) => ({
      key,
      label,
      unit,
    })),
    checkpoints: checkpoints.map(
      ({ key, epoch, shortName, label, values, ...rest }) => ({
        key,
        epoch,
        shortName,
        label,
        values,
        wireWaste: Object.fromEntries(
          readWireWaste({ key, epoch, shortName, label, values, ...rest }),
        ),
      }),
    ),
  };
}

export function renderCheckpointInspector(
  checkpoints: readonly EpochCheckpoint[],
): string {
  const latest = checkpoints.at(-1);
  if (!latest) return "";
  const panes = checkpoints.map((cp, index) =>
    renderPane(checkpoints[index - 1], cp, cp === latest),
  );
  return [
    `<section class="panel inspector" id="cp-inspector" data-active-cp="${escapeHtml(latest.key)}">`,
    renderCompareControls(checkpoints, latest),
    ...panes,
    `</section>`,
  ].join("\n");
}
