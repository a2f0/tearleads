/**
 * Renders the Rust / WASM Core view: `@tearleads/crypto` (JS) vs
 * `@tearleads/core` (Rust WASM + Protobuf FFI) latency benchmarks grouped by
 * migration slice, binary size, and which operations have migrated
 * (`packages/performance/results/rust-core/benchmarks.json`), followed by the
 * engine-worker panels (`results/engine-worker/benchmarks.json`).
 */

import type { EngineWorkerAsset, EngineWorkerLedger } from "./engineWorker";
import {
  latestEngineWasmAsset,
  renderEngineWorkerSections,
} from "./engineWorkerView";
import type {
  RustCoreBenchmarkLedger,
  RustCoreOperationBenchmark,
  RustCoreRunEntry,
  RustCoreSuiteInfo,
} from "./rustCore";
import { escapeHtml, formatIsoDate, GITHUB_REPO_URL } from "./web";

const NOT_MIGRATED = "not yet migrated";

interface Badge {
  readonly className: string;
  readonly text: string;
}

/** An operation that has a Rust arm, with its Rust figures narrowed. */
interface ComparedOperation extends RustCoreOperationBenchmark {
  readonly rustWasmMs: number;
  readonly speedup: number;
}

interface SuiteGroup {
  readonly suite: RustCoreSuiteInfo;
  readonly operations: readonly RustCoreOperationBenchmark[];
  readonly compared: readonly ComparedOperation[];
  readonly migratedCount: number;
}

function formatMs(value: number): string {
  if (value >= 10) return `${value.toFixed(2)} ms`;
  if (value >= 0.1) return `${value.toFixed(3)} ms`;
  return `${(value * 1000).toFixed(2)} µs`;
}

function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatSpeedup(value: number): string {
  return `${value.toFixed(2)}×`;
}

function badgeHtml(badge: Badge): string {
  return `<span class="${badge.className}">${escapeHtml(badge.text)}</span>`;
}

function speedupBadge(speedup: number, includeDirection = false): Badge {
  if (speedup >= 1.05) {
    return {
      className: "badge badge-good",
      text: includeDirection
        ? `${formatSpeedup(speedup)} faster`
        : formatSpeedup(speedup),
    };
  }
  if (speedup <= 0.95) {
    const slowFactor = speedup > 0 ? 1 / speedup : 0;
    return {
      className: "badge badge-bad",
      text: includeDirection
        ? `${formatSpeedup(slowFactor)} slower`
        : formatSpeedup(speedup),
    };
  }
  return {
    className: "badge badge-neutral",
    text: includeDirection
      ? `${formatSpeedup(speedup)} (~parity)`
      : formatSpeedup(speedup),
  };
}

function comparedOperations(
  operations: readonly RustCoreOperationBenchmark[],
): ComparedOperation[] {
  return operations.flatMap((op) =>
    op.rustWasmMs === null || op.speedup === null
      ? []
      : [{ ...op, rustWasmMs: op.rustWasmMs, speedup: op.speedup }],
  );
}

function migratedCount(
  operations: readonly RustCoreOperationBenchmark[],
): number {
  return operations.filter((op) => op.activeBackend === "rust-wasm").length;
}

function groupBySuite(run: RustCoreRunEntry): SuiteGroup[] {
  return run.suites.map((suite) => {
    const operations = run.operations.filter((op) => op.suite === suite.id);
    return {
      suite,
      operations,
      compared: comparedOperations(operations),
      migratedCount: migratedCount(operations),
    };
  });
}

function suiteStatusBadge(group: SuiteGroup): Badge {
  if (group.migratedCount === 0) {
    return { className: "badge badge-neutral", text: NOT_MIGRATED };
  }
  if (group.migratedCount === group.operations.length) {
    return { className: "badge badge-good", text: "on Rust/WASM" };
  }
  return {
    className: "badge badge-neutral",
    text: `${group.migratedCount} / ${group.operations.length} migrated`,
  };
}

/** The run's Rust/WASM speedup, or `null` when no operation has a Rust arm. */
function comparedSpeedup(run: RustCoreRunEntry): string | null {
  return comparedOperations(run.operations).length === 0
    ? null
    : formatSpeedup(run.geoMeanSpeedup);
}

export function rustCoreTabLabel(ledger: RustCoreBenchmarkLedger): string {
  const latest = ledger.runs.at(-1);
  const speedup = latest ? comparedSpeedup(latest) : null;
  return speedup === null
    ? "Rust / WASM Core"
    : `Rust / WASM Core (${speedup})`;
}

/** The headline for the page description: speedup over the compared operations. */
export function rustCoreSummary(run: RustCoreRunEntry): string {
  const speedup = comparedSpeedup(run);
  if (speedup === null) {
    return `${run.operations.length} crypto operations benchmarked ahead of their Rust/WASM migration`;
  }
  const compared = comparedOperations(run.operations).length;
  return `${speedup} Rust/WASM crypto speedup across ${compared} compared operations (${migratedCount(run.operations)} of ${run.operations.length} migrated)`;
}

function kpiCard(input: {
  readonly dim: string;
  readonly label: string;
  readonly value: string;
  readonly badge?: Badge;
  readonly sub: string;
}): string {
  const badge = input.badge ? badgeHtml(input.badge) : "";
  return `<article class="kpi-card"><div class="kpi-head"><span class="kpi-dim">${escapeHtml(input.dim)}</span>${badge}</div><div class="kpi-label">${escapeHtml(input.label)}</div><div class="kpi-row"><strong class="kpi-val">${escapeHtml(input.value)}</strong></div><div class="kpi-sub">${escapeHtml(input.sub)}</div></article>`;
}

function peakGainCard(compared: readonly ComparedOperation[]): string {
  const [first, ...rest] = compared;
  if (!first) {
    return kpiCard({
      dim: "Peak gain",
      label: "No operation has a Rust arm yet",
      value: "—",
      sub: "awaiting the first Rust service",
    });
  }
  const peak = rest.reduce(
    (best, op) => (op.speedup > best.speedup ? op : best),
    first,
  );
  return kpiCard({
    dim: "Peak gain",
    label: peak.label,
    value: formatSpeedup(peak.speedup),
    sub: `${formatMs(peak.jsBaselineMs)} → ${formatMs(peak.rustWasmMs)}`,
  });
}

function engineWasmCard(asset: EngineWorkerAsset | null): string {
  if (!asset) return "";
  return kpiCard({
    dim: "Engine WASM",
    label: asset.label,
    value: formatKb(asset.gzipBytes),
    sub: `gzip · ${formatKb(asset.rawBytes)} raw · worker engine (wasm32-wasip1)`,
  });
}

function renderKpis(
  latest: RustCoreRunEntry,
  engineWasm: EngineWorkerAsset | null,
): string {
  const compared = comparedOperations(latest.operations);
  const wiredCount = migratedCount(latest.operations);
  const totalOps = latest.operations.length;
  const wallRatio = latest.totalJsMs / Math.max(latest.totalRustWasmMs, 0.0001);
  const wallBadge = speedupBadge(wallRatio);
  const wiredSub =
    wiredCount === 0
      ? "benchmarked via @tearleads/core · awaiting codegen wiring"
      : `${formatSpeedup(latest.activeGeoMeanSpeedup)} active geo-mean speedup over migrated operations`;
  const initSuffix =
    latest.wasm.initMs === undefined
      ? ""
      : ` · cold init ${formatMs(latest.wasm.initMs)}`;
  return [
    `<div class="kpi-grid">`,
    kpiCard({
      dim: "Geo-mean speedup",
      label: "Rust/WASM vs JS baseline",
      value: comparedSpeedup(latest) ?? "—",
      ...(compared.length === 0
        ? {}
        : {
            badge: {
              className: wallBadge.className,
              text: `${wallBadge.text} wall`,
            },
          }),
      sub: `${formatMs(latest.totalJsMs)} JS → ${formatMs(latest.totalRustWasmMs)} WASM (${compared.length} compared ops)`,
    }),
    peakGainCard(compared),
    kpiCard({
      dim: "WASM binary",
      label: "tearleads_wasm_bg.wasm",
      value: formatKb(latest.wasm.gzipBytes),
      sub: `gzip · ${formatKb(latest.wasm.rawBytes)} raw${initSuffix} · opt-level=z + wasm-opt -Oz`,
    }),
    engineWasmCard(engineWasm),
    kpiCard({
      dim: "Active wiring",
      label: "@tearleads/crypto on Rust/WASM",
      value: `${wiredCount} / ${totalOps}`,
      sub: wiredSub,
    }),
    `</div>`,
  ].join("\n");
}

function sumOf(
  operations: readonly RustCoreOperationBenchmark[],
  pick: (op: RustCoreOperationBenchmark) => number,
): number {
  return operations.reduce((sum, op) => sum + pick(op), 0);
}

function renderSliceSummary(groups: readonly SuiteGroup[]): string {
  const rows = groups
    .map((group) => {
      const jsMs = sumOf(group.operations, (op) => op.jsBaselineMs);
      const activeMs = sumOf(group.operations, (op) => op.activeCryptoMs);
      return `<tr><td>${escapeHtml(group.suite.label)}</td><td class="num">${group.operations.length}</td><td class="num">${group.migratedCount} / ${group.operations.length}</td><td class="num">${escapeHtml(formatMs(jsMs))}</td><td class="num">${escapeHtml(formatMs(activeMs))}</td><td>${badgeHtml(suiteStatusBadge(group))}</td></tr>`;
    })
    .join("\n");

  return [
    `<section class="panel" id="core-slices">`,
    `<div class="panel-head"><div><h3>Migration by slice</h3><p class="muted">One suite per migration slice. Times are one pass of every operation in the slice: the JS baseline, and what <code>@tearleads/crypto</code> takes today.</p></div></div>`,
    `<div class="scroll-box"><table class="data-table">`,
    `<thead><tr><th>Slice</th><th class="num">Operations</th><th class="num">On Rust/WASM</th><th class="num">JS baseline</th><th class="num">Active crypto</th><th>Status</th></tr></thead>`,
    `<tbody>${rows}</tbody>`,
    `</table></div>`,
    `</section>`,
  ].join("\n");
}

function barWidth(valueMs: number, maxMs: number): string {
  return Math.max(1.5, Math.min(100, (valueMs / maxMs) * 100)).toFixed(1);
}

function renderComparedBars(op: ComparedOperation): string {
  const showActiveSeparately = op.activeBackend === "rust-wasm";
  const maxMs = Math.max(
    op.jsBaselineMs,
    op.rustWasmMs,
    showActiveSeparately ? op.activeCryptoMs : 0,
    0.0001,
  );
  const activeRow = showActiveSeparately
    ? `<div class="core-bar-line"><span class="core-bar-tag">Active</span><div class="bar-track core-track"><span class="bar-fill" style="width:${barWidth(op.activeCryptoMs, maxMs)}%"></span></div><span class="core-bar-val">${escapeHtml(formatMs(op.activeCryptoMs))}</span></div>`
    : "";
  return [
    `<div class="core-op-row">`,
    `<div class="core-op-head">`,
    `<span class="core-op-name"><span class="hm-dim">${escapeHtml(op.slice)}</span> ${escapeHtml(op.label)}</span>`,
    badgeHtml(speedupBadge(op.speedup, true)),
    `</div>`,
    `<div class="core-bar-line"><span class="core-bar-tag">JS</span><div class="bar-track core-track"><span class="bar-fill-test" style="width:${barWidth(op.jsBaselineMs, maxMs)}%"></span></div><span class="core-bar-val">${escapeHtml(formatMs(op.jsBaselineMs))}</span></div>`,
    `<div class="core-bar-line"><span class="core-bar-tag">WASM</span><div class="bar-track core-track"><span class="bar-fill" style="width:${barWidth(op.rustWasmMs, maxMs)}%"></span></div><span class="core-bar-val">${escapeHtml(formatMs(op.rustWasmMs))}</span></div>`,
    activeRow,
    `</div>`,
  ]
    .filter(Boolean)
    .join("\n");
}

function renderSuiteBars(group: SuiteGroup): string {
  const waiting = group.operations.length - group.compared.length;
  const waitingNote =
    waiting === 0
      ? ""
      : `<p class="muted">${waiting} ${waiting === 1 ? "operation" : "operations"} ${NOT_MIGRATED}: JS baseline recorded, no Rust arm to compare.</p>`;
  return [
    `<div class="core-suite">`,
    `<div class="core-op-head"><h4 class="core-suite-name">${escapeHtml(group.suite.label)}</h4>${badgeHtml(suiteStatusBadge(group))}</div>`,
    group.compared.length === 0
      ? ""
      : `<div class="core-bars">${group.compared.map(renderComparedBars).join("\n")}</div>`,
    waitingNote,
    `</div>`,
  ]
    .filter(Boolean)
    .join("\n");
}

function renderBeforeAfterBars(groups: readonly SuiteGroup[]): string {
  return [
    `<section class="panel" id="core-before-after">`,
    `<div class="panel-head">`,
    `<div><h3>Before (JS) vs After (Rust / WASM)</h3><p class="muted">Scaled to the slower bar per operation (lower is faster). Includes full Protobuf encode/decode and WASM FFI round-trip.</p></div>`,
    `<ul class="cb-key">`,
    `<li><svg class="cb-key-swatch" viewBox="0 0 22 6" aria-hidden="true"><line x1="0" y1="3" x2="22" y2="3" stroke="var(--chart-test)" stroke-width="5" stroke-linecap="round"/></svg>JS baseline</li>`,
    `<li><svg class="cb-key-swatch" viewBox="0 0 22 6" aria-hidden="true"><line x1="0" y1="3" x2="22" y2="3" stroke="var(--accent)" stroke-width="5" stroke-linecap="round"/></svg>Rust/WASM (@tearleads/core)</li>`,
    `</ul>`,
    `</div>`,
    `<div class="core-suites">${groups.map(renderSuiteBars).join("\n")}</div>`,
    `</section>`,
  ].join("\n");
}

function renderOperationRow(op: RustCoreOperationBenchmark): string {
  const backendBadge =
    op.activeBackend === "rust-wasm"
      ? `<span class="badge badge-good">rust-wasm</span>`
      : `<span class="badge badge-neutral">js${op.rustWasmMs === null ? ` · ${NOT_MIGRATED}` : ""}</span>`;
  const rustCell =
    op.rustWasmMs === null ? "—" : escapeHtml(formatMs(op.rustWasmMs));
  const speedupCell =
    op.speedup === null ? "—" : badgeHtml(speedupBadge(op.speedup));
  return `<tr><td>${escapeHtml(op.slice)}</td><td>${escapeHtml(op.label)}</td><td class="num">${escapeHtml(formatMs(op.jsBaselineMs))}</td><td class="num">${rustCell}</td><td class="num">${escapeHtml(formatMs(op.activeCryptoMs))}</td><td class="num">${speedupCell}</td><td>${backendBadge}</td></tr>`;
}

function renderOperationTable(
  latest: RustCoreRunEntry,
  groups: readonly SuiteGroup[],
): string {
  const rows = groups
    .map((group) =>
      [
        `<tr class="core-suite-row"><th colspan="7" scope="colgroup">${escapeHtml(group.suite.label)} · ${group.migratedCount} / ${group.operations.length} on Rust/WASM</th></tr>`,
        ...group.operations.map(renderOperationRow),
      ].join("\n"),
    )
    .join("\n");

  return [
    `<section class="panel" id="core-operations">`,
    `<div class="panel-head"><div><h3>Operation breakdown</h3><p class="muted">Median per-operation latency across ${latest.operations[0]?.samples ?? 0} samples on Bun ${escapeHtml(latest.runtime.bun)} (${escapeHtml(latest.runtime.platform)}/${escapeHtml(latest.runtime.arch)}${latest.runtime.cpu ? ` · ${escapeHtml(latest.runtime.cpu)}` : ""}). The JS baseline is carried from the first checkpoint that measured the operation on JavaScript.</p></div></div>`,
    `<div class="scroll-box"><table class="data-table">`,
    `<thead><tr><th>Group</th><th>Operation</th><th class="num">JS baseline</th><th class="num">Rust / WASM</th><th class="num">Active crypto</th><th class="num">Speedup</th><th>Active backend</th></tr></thead>`,
    `<tbody>${rows}</tbody>`,
    `</table></div>`,
    `</section>`,
  ].join("\n");
}

function renderRunHistory(runs: readonly RustCoreRunEntry[]): string {
  const rows = [...runs]
    .reverse()
    .map((run) => {
      const shortRev = run.revision.slice(0, 9);
      const revLink = `<a href="${GITHUB_REPO_URL}/commit/${encodeURIComponent(run.revision)}"><code>${escapeHtml(shortRev)}</code></a>`;
      const prLink = run.pr
        ? `<a href="${GITHUB_REPO_URL}/pull/${run.pr}">#${run.pr}</a>`
        : "—";
      const initCell =
        run.wasm.initMs === undefined
          ? "—"
          : escapeHtml(formatMs(run.wasm.initMs));
      return `<tr><td><code>${escapeHtml(run.id)}</code></td><td>${escapeHtml(formatIsoDate(run.recordedAt.slice(0, 10)))}</td><td>${revLink}</td><td>${prLink}</td><td class="num">${escapeHtml(formatKb(run.wasm.gzipBytes))}</td><td class="num">${initCell}</td><td class="num">${escapeHtml(comparedSpeedup(run) ?? "—")}</td><td class="num">${migratedCount(run.operations)}/${run.operations.length}</td><td>${escapeHtml(run.label)}</td></tr>`;
    })
    .join("\n");

  return [
    `<section class="panel" id="core-history">`,
    `<div class="panel-head"><div><h3>Migration checkpoints (${runs.length})</h3><p class="muted">Recorded with <code>bun run perf:rust-core --record</code> into <code>packages/performance/results/rust-core/benchmarks.json</code>.</p></div></div>`,
    `<div class="scroll-box"><table class="data-table">`,
    `<thead><tr><th>Checkpoint</th><th>Date</th><th>Revision</th><th>PR</th><th class="num">WASM gzip</th><th class="num" title="Machine-local median WASM compile and init time">Cold init</th><th class="num">Geo-mean</th><th class="num">Wired</th><th>Notes</th></tr></thead>`,
    `<tbody>${rows}</tbody>`,
    `</table></div>`,
    `</section>`,
  ].join("\n");
}

export function renderRustCoreView(
  ledger: RustCoreBenchmarkLedger,
  engineWorker?: EngineWorkerLedger,
): string {
  const latest = ledger.runs.at(-1);
  if (!latest) {
    return `<section class="section-core"><p class="muted">No Rust / WASM core benchmarks recorded yet.</p></section>`;
  }
  const groups = groupBySuite(latest);

  return [
    `<section class="section-core" aria-label="Rust / WASM Core benchmarks">`,
    renderKpis(
      latest,
      engineWorker ? latestEngineWasmAsset(engineWorker) : null,
    ),
    renderSliceSummary(groups),
    renderBeforeAfterBars(groups),
    renderOperationTable(latest, groups),
    renderRunHistory(ledger.runs),
    engineWorker ? renderEngineWorkerSections(engineWorker) : "",
    `</section>`,
  ].join("\n");
}
