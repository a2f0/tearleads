/**
 * Pure explicit state machine and diff engine for the Epoch Inspector's
 * interactive `Compare A -> B` checkpoint selector. Supports comparing any two
 * checkpoints within or across epochs (defaulting to previous -> selected).
 *
 * `clientScript.ts` embeds every exported function here by source
 * (`Function.prototype.toString`), so each function must use only its
 * parameters, built-ins, and other exported functions in this module.
 */

export type CheckpointCompareState =
  | { readonly status: "static" }
  | {
      readonly status: "comparing";
      readonly baselineKey: string;
      readonly targetKey: string;
    }
  | {
      readonly status: "same";
      readonly checkpointKey: string;
    };

export type CheckpointCompareEvent =
  | {
      readonly type: "enable";
      readonly baselineKey: string;
      readonly targetKey: string;
    }
  | { readonly type: "setBaseline"; readonly key: string }
  | { readonly type: "setTarget"; readonly key: string }
  | {
      readonly type: "selectTarget";
      readonly targetKey: string;
      readonly defaultBaselineKey: string | null;
    }
  | { readonly type: "swap" };

export interface CompareMetricSpec {
  readonly key: string;
  readonly dimension: string;
  readonly label: string;
  readonly unit: string;
  readonly direction: "lower-is-better" | "neutral";
  readonly noiseThresholdPct: number;
}

export interface CompareWireWasteSpec {
  readonly key: string;
  readonly label: string;
  readonly unit: string;
}

export interface CompareCheckpointRecord {
  readonly key: string;
  readonly epoch: number;
  readonly shortName: string;
  readonly label: string;
  readonly values: Readonly<Record<string, number>>;
  readonly wireWaste: Readonly<Record<string, number>>;
}

export type CompareVerdict =
  | "improved"
  | "regressed"
  | "changed"
  | "unchanged"
  | "baseline"
  | "missing";

export interface CompareMetricRow {
  readonly spec: CompareMetricSpec;
  readonly before: number | undefined;
  readonly after: number | undefined;
  readonly delta: number | undefined;
  readonly pct: number | undefined;
  readonly verdict: CompareVerdict;
}

export interface CompareWireRow {
  readonly spec: CompareWireWasteSpec;
  readonly before: number | undefined;
  readonly after: number | undefined;
  readonly pct: number | undefined;
}

export type CompareCounts = Readonly<
  Record<Exclude<CompareVerdict, "missing">, number>
>;

export interface CompareSummary {
  readonly crossEpoch: boolean;
  readonly rows: readonly CompareMetricRow[];
  readonly wireRows: readonly CompareWireRow[];
  readonly counts: CompareCounts;
}

export function settleCheckpointCompare(
  baselineKey: string,
  targetKey: string,
): CheckpointCompareState {
  return baselineKey === targetKey
    ? { status: "same", checkpointKey: targetKey }
    : { status: "comparing", baselineKey, targetKey };
}

export function activeComparePair(
  state: CheckpointCompareState,
): { readonly baselineKey: string; readonly targetKey: string } | null {
  if (state.status === "static") return null;
  if (state.status === "same") {
    return { baselineKey: state.checkpointKey, targetKey: state.checkpointKey };
  }
  return { baselineKey: state.baselineKey, targetKey: state.targetKey };
}

/** Explicit state machine transition for `Compare A -> B` selection. */
export function transitionCheckpointCompare(
  state: CheckpointCompareState,
  event: CheckpointCompareEvent,
  validKeys: readonly string[],
): CheckpointCompareState {
  if (event.type === "enable") {
    if (
      !validKeys.includes(event.baselineKey) ||
      !validKeys.includes(event.targetKey)
    ) {
      return state;
    }
    return settleCheckpointCompare(event.baselineKey, event.targetKey);
  }
  const active = activeComparePair(state);
  if (!active) return state;
  if (event.type === "swap") {
    return settleCheckpointCompare(active.targetKey, active.baselineKey);
  }
  if (event.type === "setBaseline") {
    return validKeys.includes(event.key)
      ? settleCheckpointCompare(event.key, active.targetKey)
      : state;
  }
  if (event.type === "setTarget") {
    return validKeys.includes(event.key)
      ? settleCheckpointCompare(active.baselineKey, event.key)
      : state;
  }
  if (!validKeys.includes(event.targetKey)) return state;
  const fallbackBase =
    event.defaultBaselineKey !== null &&
    validKeys.includes(event.defaultBaselineKey)
      ? event.defaultBaselineKey
      : event.targetKey;
  return settleCheckpointCompare(fallbackBase, event.targetKey);
}

export function escapeCompareHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function formatCompareMetricValue(value: number, unit: string): string {
  if (!Number.isFinite(value)) return "—";
  if (unit === "B") {
    const abs = Math.abs(value);
    if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(2)} MB`;
    if (abs >= 1_000) return `${(value / 1_000).toFixed(1)} KB`;
    return `${Math.round(value).toLocaleString("en-US")} B`;
  }
  if (unit === "ms") {
    if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(2)} s`;
    return `${Number(value.toFixed(1)).toLocaleString("en-US")} ms`;
  }
  const formatted = Number.isInteger(value)
    ? value.toLocaleString("en-US")
    : value.toLocaleString("en-US", {
        minimumFractionDigits: 0,
        maximumFractionDigits: 1,
      });
  return `${formatted} ${unit}`;
}

export function formatCompareSignedPercent(pct: number): string {
  if (!Number.isFinite(pct) || Math.abs(pct) < 0.05) return "0%";
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

export function computeCompareMetricRow(
  spec: CompareMetricSpec,
  before: number | undefined,
  after: number | undefined,
): CompareMetricRow {
  if (after === undefined) {
    return {
      spec,
      before,
      after,
      delta: undefined,
      pct: undefined,
      verdict: "missing",
    };
  }
  if (before === undefined) {
    return {
      spec,
      before,
      after,
      delta: undefined,
      pct: undefined,
      verdict: "baseline",
    };
  }
  const delta = after - before;
  const pct = before === 0 ? (after === 0 ? 0 : 100) : (delta / before) * 100;
  if (delta === 0 || Math.abs(pct) <= spec.noiseThresholdPct) {
    return { spec, before, after, delta, pct, verdict: "unchanged" };
  }
  if (spec.direction === "neutral") {
    return { spec, before, after, delta, pct, verdict: "changed" };
  }
  return {
    spec,
    before,
    after,
    delta,
    pct,
    verdict: delta < 0 ? "improved" : "regressed",
  };
}

/** Pure checkpoint A -> B diff across scorecard metrics and wire-waste fields. */
export function compareCheckpoints(
  specs: readonly CompareMetricSpec[],
  wireSpecs: readonly CompareWireWasteSpec[],
  baseline: CompareCheckpointRecord,
  target: CompareCheckpointRecord,
): CompareSummary {
  const rows = specs.map((spec) =>
    computeCompareMetricRow(
      spec,
      baseline.values[spec.key],
      target.values[spec.key],
    ),
  );
  const wireRows: CompareWireRow[] = [];
  for (const wireSpec of wireSpecs) {
    const before = baseline.wireWaste[wireSpec.key];
    const after = target.wireWaste[wireSpec.key];
    if (before === undefined && after === undefined) continue;
    const pct =
      before !== undefined && after !== undefined
        ? before === 0
          ? after === 0
            ? 0
            : 100
          : ((after - before) / before) * 100
        : undefined;
    wireRows.push({ spec: wireSpec, before, after, pct });
  }
  const count = (v: CompareVerdict) =>
    rows.filter((row) => row.verdict === v).length;
  return {
    crossEpoch: baseline.epoch !== target.epoch,
    rows,
    wireRows,
    counts: {
      improved: count("improved"),
      regressed: count("regressed"),
      changed: count("changed"),
      unchanged: count("unchanged"),
      baseline: count("baseline"),
    },
  };
}

export function renderCompareSummaryHeader(
  summary: CompareSummary,
  baseline: CompareCheckpointRecord,
  target: CompareCheckpointRecord,
): string {
  const parts: readonly (readonly [number, string, string])[] = [
    [summary.counts.improved, "improved", "ch-good"],
    [summary.counts.regressed, "regressed", "ch-bad"],
    [summary.counts.changed, "changed", ""],
    [summary.counts.unchanged, "unchanged", ""],
    [summary.counts.baseline, "newly measured", ""],
  ];
  const countsHtml = parts
    .filter(([n], idx) => n > 0 || idx === 3)
    .map(
      ([n, label, cls]) =>
        `<span${cls ? ` class="${cls}"` : ""}>${n} ${label}</span>`,
    )
    .join(" · ");
  const crossNote = summary.crossEpoch
    ? ` <span class="badge badge-neutral">cross-epoch E${baseline.epoch} → E${target.epoch}</span>`
    : "";
  return `<p class="ch-summary">Comparing <strong>${escapeCompareHtml(baseline.shortName)}</strong> → <strong>${escapeCompareHtml(target.shortName)}</strong>${crossNote}: ${countsHtml}</p>`;
}

export function formatCompareCell(
  value: number | undefined,
  unit: string,
): string {
  return value === undefined ? "—" : formatCompareMetricValue(value, unit);
}

export function renderCompareDiffRow(
  labelHtml: string,
  before: number | undefined,
  after: number | undefined,
  unit: string,
  pct: number | undefined,
  badgeClass: string | null,
): string {
  const beforeTxt = escapeCompareHtml(formatCompareCell(before, unit));
  const afterTxt = escapeCompareHtml(formatCompareCell(after, unit));
  const pctTxt =
    pct === undefined ? "" : escapeCompareHtml(formatCompareSignedPercent(pct));
  const changeCell = badgeClass
    ? `<span class="badge ${badgeClass}">${pctTxt}</span>`
    : pctTxt;
  return `<tr><td class="ch-metric">${labelHtml}</td><td class="num">${beforeTxt}</td><td class="ch-arrow" aria-hidden="true">→</td><td class="num">${afterTxt}</td><td class="num">${changeCell}</td></tr>`;
}

export function renderCompareMetricRowsHtml(
  summary: CompareSummary,
  baseline: CompareCheckpointRecord,
  target: CompareCheckpointRecord,
): string {
  const groups: readonly (readonly [CompareVerdict, string, string, string])[] =
    [
      ["regressed", "Regressed", "badge-bad", ' class="ch-bad"'],
      ["improved", "Improved", "badge-good", ' class="ch-good"'],
      ["changed", "Changed", "badge-neutral", ""],
    ];

  const groupBodies = groups.flatMap(([verdict, title, badge, tone]) => {
    const matched = summary.rows
      .filter((row) => row.verdict === verdict)
      .sort(
        (left, right) => Math.abs(right.pct ?? 0) - Math.abs(left.pct ?? 0),
      );
    if (matched.length === 0) return [];
    const trHtml = matched
      .map((row) =>
        renderCompareDiffRow(
          `<span class="ch-dim">${escapeCompareHtml(row.spec.dimension)}</span>${escapeCompareHtml(row.spec.label)}`,
          row.before,
          row.after,
          row.spec.unit,
          row.pct,
          badge,
        ),
      )
      .join("");
    return [
      `<tbody><tr class="ch-group"><th colspan="5" scope="rowgroup"${tone}>${escapeCompareHtml(title)} · ${matched.length}</th></tr>${trHtml}</tbody>`,
    ];
  });

  if (groupBodies.length === 0) {
    return `<p class="muted">No scorecard metric moved past its noise threshold between these checkpoints.</p>`;
  }
  return `<div class="scroll-box"><table class="change-table"><thead><tr><th scope="col">Metric</th><th scope="col" class="num">${escapeCompareHtml(baseline.shortName)}</th><th aria-hidden="true"></th><th scope="col" class="num">${escapeCompareHtml(target.shortName)}</th><th scope="col" class="num">Change</th></tr></thead>${groupBodies.join("")}</table></div>`;
}

export function renderCompareWireRowsHtml(
  wireRows: readonly CompareWireRow[],
  baseline: CompareCheckpointRecord,
  target: CompareCheckpointRecord,
): string {
  if (wireRows.length === 0) return "";
  const body = wireRows
    .map((row) =>
      renderCompareDiffRow(
        escapeCompareHtml(row.spec.label),
        row.before,
        row.after,
        row.spec.unit,
        row.pct,
        null,
      ),
    )
    .join("");
  return `<div class="cp-compare-wire"><h5>Wire waste (${escapeCompareHtml(baseline.shortName)} → ${escapeCompareHtml(target.shortName)})</h5><div class="scroll-box"><table class="change-table"><thead><tr><th scope="col">Field</th><th scope="col" class="num">${escapeCompareHtml(baseline.shortName)}</th><th aria-hidden="true"></th><th scope="col" class="num">${escapeCompareHtml(target.shortName)}</th><th scope="col" class="num">Change</th></tr></thead><tbody>${body}</tbody></table></div></div>`;
}

/** Render the interactive `Compare A -> B` diff summary and tables as HTML. */
export function renderCheckpointCompareHtml(
  specs: readonly CompareMetricSpec[],
  wireSpecs: readonly CompareWireWasteSpec[],
  baseline: CompareCheckpointRecord,
  target: CompareCheckpointRecord,
): string {
  if (baseline.key === target.key) {
    return `<p class="muted">Baseline A and Target B are both <strong>${escapeCompareHtml(target.shortName)}</strong>. Choose two different checkpoints to inspect their delta.</p>`;
  }
  const summary = compareCheckpoints(specs, wireSpecs, baseline, target);
  return [
    renderCompareSummaryHeader(summary, baseline, target),
    renderCompareMetricRowsHtml(summary, baseline, target),
    renderCompareWireRowsHtml(summary.wireRows, baseline, target),
  ].join("");
}
