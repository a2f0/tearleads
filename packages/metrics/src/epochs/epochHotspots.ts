/**
 * Longitudinal views over fields every epoch snapshot already records but the
 * scorecard does not chart: the wire-waste breakdown under
 * `canaries.redundantBytes` (plus manifest citations and WebSocket hints), and
 * the top API DB routes (`canaries.topApiRoutes`) tracked across checkpoints
 * with their rank shifts.
 */

import {
  escapeHtml,
  formatMetricValue,
  formatNumber,
  formatSignedPercent,
} from "../web";
import { isRecord } from "./epochMetricHelpers";
import { matchingCanaryAggregatePair } from "./epochPairPickers";
import type { EpochCheckpoint, TopApiRoute } from "./epochs";

interface WireWasteField {
  readonly key: string;
  readonly label: string;
  readonly unit: string;
  /** Bytes fields stack into `redundantBytes`; counts are shown beside them. */
  readonly stacked: boolean;
  readonly color: string;
}

export const WIRE_WASTE_FIELDS: readonly WireWasteField[] = [
  {
    key: "echoBytes",
    label: "Echoed bytes",
    unit: "B",
    stacked: true,
    color: "var(--accent)",
  },
  {
    key: "redeliveredBytes",
    label: "Redelivered bytes",
    unit: "B",
    stacked: true,
    color: "var(--chart-test)",
  },
  {
    key: "reDownloadedUploadBytes",
    label: "Re-downloaded uploads",
    unit: "B",
    stacked: true,
    color: "var(--warn)",
  },
  {
    key: "manifestCitations",
    label: "Manifest citations",
    unit: "citations",
    stacked: false,
    color: "",
  },
  {
    key: "wsHints",
    label: "WebSocket hints",
    unit: "hints",
    stacked: false,
    color: "",
  },
];

/** Reads the wire-waste fields from a checkpoint's `canaries` summary. */
export function readWireWaste(
  cp: EpochCheckpoint,
): ReadonlyMap<string, number> {
  const values = new Map<string, number>();
  const { canaries } = cp.rawSnapshot;
  if (!isRecord(canaries)) return values;
  for (const field of WIRE_WASTE_FIELDS) {
    const value = canaries[field.key];
    if (typeof value === "number" && Number.isFinite(value)) {
      values.set(field.key, value);
    }
  }
  return values;
}

export interface RouteCell extends TopApiRoute {
  /** 1-based position in the checkpoint's top-route list. */
  readonly rank: number;
}

export type RankShift =
  | { readonly kind: "new" }
  | { readonly kind: "dropped" }
  | { readonly kind: "moved"; readonly by: number }
  | { readonly kind: "steady" }
  | { readonly kind: "transient" }
  | { readonly kind: "baseline" };

export interface RouteHistory {
  readonly route: string;
  /** One entry per checkpoint; `undefined` when the route was not in its top list. */
  readonly cells: readonly (RouteCell | undefined)[];
  readonly shift: RankShift;
}

function cellFor(
  cp: EpochCheckpoint | undefined,
  route: string,
): RouteCell | undefined {
  if (!cp) return undefined;
  const index = cp.topApiRoutes.findIndex((item) => item.route === route);
  const item = cp.topApiRoutes[index];
  return item ? { ...item, rank: index + 1 } : undefined;
}

/**
 * Rank shift from `before` to `after`; a positive `by` means the route climbed
 * (now costs relatively more).
 */
export function rankShift(
  before: RouteCell | undefined,
  after: RouteCell | undefined,
  seenBetween: boolean,
): RankShift {
  if (before && after) {
    return before.rank === after.rank
      ? { kind: "steady" }
      : { kind: "moved", by: before.rank - after.rank };
  }
  if (after) return { kind: "new" };
  if (before) return { kind: "dropped" };
  return seenBetween ? { kind: "transient" } : { kind: "steady" };
}

function maxStatements(history: RouteHistory): number {
  return Math.max(0, ...history.cells.map((cell) => cell?.statements ?? 0));
}

/**
 * Every route that appears in any checkpoint's top list, ordered by its
 * statements on the last checkpoint, then by its peak statements.
 */
export function buildRouteHistories(
  checkpoints: readonly EpochCheckpoint[],
): RouteHistory[] {
  const routes = new Set<string>();
  for (const cp of checkpoints) {
    for (const item of cp.topApiRoutes) routes.add(item.route);
  }
  const histories = [...routes].map((route) => {
    const cells = checkpoints.map((cp) => cellFor(cp, route));
    const shift: RankShift =
      cells.length < 2
        ? { kind: "baseline" }
        : rankShift(
            cells[0],
            cells.at(-1),
            cells.some((cell) => cell !== undefined),
          );
    return { route, cells, shift };
  });
  return histories.sort(
    (left, right) =>
      (right.cells.at(-1)?.statements ?? -1) -
        (left.cells.at(-1)?.statements ?? -1) ||
      maxStatements(right) - maxStatements(left) ||
      (left.route < right.route ? -1 : left.route > right.route ? 1 : 0),
  );
}

/** Rank shift of one route between two checkpoints of the same epoch. */
export function stepRankShift(
  prev: EpochCheckpoint | undefined,
  cp: EpochCheckpoint,
  route: string,
): RankShift | undefined {
  if (!prev || prev.epoch !== cp.epoch || prev.topApiRoutes.length === 0) {
    return undefined;
  }
  const before = cellFor(prev, route);
  const after = cellFor(cp, route);
  return before || after ? rankShift(before, after, false) : undefined;
}

export function formatRankShift(shift: RankShift): string {
  switch (shift.kind) {
    case "new":
      return "new";
    case "dropped":
      return "dropped";
    case "moved":
      return shift.by > 0 ? `↑${shift.by}` : `↓${-shift.by}`;
    case "transient":
      return "came and went";
    case "steady":
      return "=";
    case "baseline":
      return "—";
  }
}

function cpChip(cp: EpochCheckpoint): string {
  return `<button type="button" class="cp-chip" data-select-cp="${escapeHtml(cp.key)}">${escapeHtml(cp.shortName)}</button>`;
}

function renderWasteBar(
  cp: EpochCheckpoint,
  values: ReadonlyMap<string, number>,
  maxTotal: number,
): string {
  const stacked = WIRE_WASTE_FIELDS.filter((field) => field.stacked);
  if (!stacked.some((field) => values.has(field.key))) return "—";
  const total = stacked.reduce(
    (sum, field) => sum + (values.get(field.key) ?? 0),
    0,
  );
  const parts = stacked
    .map(
      (field) =>
        `${field.label}: ${formatMetricValue(values.get(field.key) ?? 0, field.unit)}`,
    )
    .join(", ");
  const tip = `${cp.shortName} — redundant bytes ${formatMetricValue(total, "B")} (${parts})`;
  const spans = stacked
    .map((field) => {
      const pct = ((values.get(field.key) ?? 0) / maxTotal) * 100;
      return `<span style="display:block;height:100%;width:${pct.toFixed(2)}%;background:${field.color}"></span>`;
    })
    .join("");
  return `<div class="bar-row" style="margin:0" tabindex="0" aria-label="${escapeHtml(tip)}"><div class="bar-track">${spans}</div></div>`;
}

function renderWasteKey(): string {
  const entries = WIRE_WASTE_FIELDS.filter((field) => field.stacked)
    .map(
      (field) =>
        `<li><svg class="cb-key-swatch" viewBox="0 0 22 6" aria-hidden="true"><rect x="1" y="0" width="20" height="6" rx="2" fill="${field.color}" /></svg>${escapeHtml(field.label)}</li>`,
    )
    .join("");
  return `<ul class="cb-key">${entries}</ul>`;
}

/** Per-checkpoint table of the wire-waste fields with a stacked bytes bar. */
export function renderWireWastePanel(
  checkpoints: readonly EpochCheckpoint[],
): string {
  const rows = checkpoints
    .map((cp) => ({ cp, values: readWireWaste(cp) }))
    .filter(({ values }) => values.size > 0);
  if (rows.length === 0) return "";
  const stackedTotal = (values: ReadonlyMap<string, number>): number =>
    WIRE_WASTE_FIELDS.filter((field) => field.stacked).reduce(
      (sum, field) => sum + (values.get(field.key) ?? 0),
      0,
    );
  const maxTotal = Math.max(
    1,
    ...rows.map(({ values }) => stackedTotal(values)),
  );
  const head = WIRE_WASTE_FIELDS.map(
    (field) => `<th scope="col" class="num">${escapeHtml(field.label)}</th>`,
  ).join("");
  const body = rows
    .map(({ cp, values }) => {
      const cells = WIRE_WASTE_FIELDS.map((field) => {
        const value = values.get(field.key);
        return `<td class="num">${value === undefined ? "—" : escapeHtml(formatMetricValue(value, field.unit))}</td>`;
      }).join("");
      return `<tr><th scope="row">${cpChip(cp)}</th>${cells}<td class="ww-bar" style="min-width:140px">${renderWasteBar(cp, values, maxTotal)}</td></tr>`;
    })
    .join("");
  return [
    `<section class="panel"><div class="panel-head"><div><h3>Wire waste breakdown</h3><p class="muted">Redundant canary bytes split into echoed, redelivered, and re-downloaded upload bytes, with manifest citations and WebSocket hints, per checkpoint.</p></div>${renderWasteKey()}</div>`,
    `<div class="scroll-box"><table class="data-table wire-waste"><thead><tr><th scope="col">Checkpoint</th>${head}<th scope="col">Redundant bytes</th></tr></thead><tbody>${body}</tbody></table></div>`,
    `</section>`,
  ].join("\n");
}

function routeCellTip(cp: EpochCheckpoint, route: string, cell: RouteCell) {
  return `${cp.shortName} — ${route}: ${formatNumber(cell.statements)} stmts · ${formatNumber(cell.requests)} reqs · ${formatNumber(cell.lockHoldStatements)} lock-hold · rank ${cell.rank}`;
}

/**
 * Top API DB routes across checkpoints: statements per checkpoint, the latest
 * requests and lock-hold statements, and the rank shift across the scope.
 */
export function renderApiHotspotTrends(
  checkpoints: readonly EpochCheckpoint[],
): string {
  const histories = buildRouteHistories(checkpoints);
  if (histories.length === 0) return "";
  const head = checkpoints
    .map((cp) => `<th scope="col" class="num">${cpChip(cp)}</th>`)
    .join("");
  const body = histories
    .map((history) => {
      const cells = history.cells
        .map((cell, index) => {
          const cp = checkpoints[index];
          if (!cell || !cp) return `<td class="num muted">—</td>`;
          const tip = escapeHtml(routeCellTip(cp, history.route, cell));
          return `<td class="num" title="${tip}" aria-label="${tip}">${escapeHtml(formatNumber(cell.statements))}</td>`;
        })
        .join("");
      const last = history.cells.at(-1);
      return `<tr><th scope="row"><code>${escapeHtml(history.route)}</code></th><td class="num">${escapeHtml(formatRankShift(history.shift))}</td><td class="num">${last ? escapeHtml(formatNumber(last.requests)) : "—"}</td><td class="num">${last ? escapeHtml(formatNumber(last.lockHoldStatements)) : "—"}</td>${cells}</tr>`;
    })
    .join("");
  return [
    `<section class="panel"><div class="panel-head"><div><h3>Top API DB hotspots over time</h3><p class="muted">SQL statements per route for every route in a checkpoint's top list; hover a value (or read its label) for requests, lock-hold statements, and rank. Rank shift compares the first and last checkpoint in this scope (↑ climbed).</p></div></div>`,
    `<div class="scroll-box"><table class="data-table api-hotspots"><thead><tr><th scope="col">Route</th><th scope="col" class="num">Rank shift</th><th scope="col" class="num">Requests (last)</th><th scope="col" class="num">Lock-hold (last)</th>${head}</tr></thead><tbody>${body}</tbody></table></div>`,
    `</section>`,
  ].join("\n");
}

/** Inspector rows: each wire-waste field before and after this checkpoint. */
export function renderWireWasteChanges(
  prev: EpochCheckpoint | undefined,
  cp: EpochCheckpoint,
): string {
  const after = readWireWaste(cp);
  if (after.size === 0) return "";
  const comparable = prev !== undefined && prev.epoch === cp.epoch;
  const rows = WIRE_WASTE_FIELDS.map((field) => {
    // Like the scorecard, compare only when both checkpoints ran the same canaries.
    const pair = comparable
      ? matchingCanaryAggregatePair(prev.rawSnapshot, cp.rawSnapshot, field.key)
      : undefined;
    const now = after.get(field.key);
    const then = pair?.[0];
    const change =
      now === undefined || then === undefined
        ? ""
        : formatSignedPercent(
            then === 0 ? (now === 0 ? 0 : 100) : ((now - then) / then) * 100,
          );
    const fmt = (value: number | undefined) =>
      value === undefined ? "—" : formatMetricValue(value, field.unit);
    return `<tr><td class="ch-metric">${escapeHtml(field.label)}</td><td class="num">${escapeHtml(fmt(then))}</td><td class="ch-arrow" aria-hidden="true">→</td><td class="num">${escapeHtml(fmt(now))}</td><td class="num">${escapeHtml(change)}</td></tr>`;
  }).join("");
  return `<section class="insp-section"><h4>Wire waste</h4><div class="scroll-box"><table class="change-table"><thead><tr><th scope="col">Field</th><th scope="col" class="num">Before</th><th aria-hidden="true"></th><th scope="col" class="num">After</th><th scope="col" class="num">Change</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}
