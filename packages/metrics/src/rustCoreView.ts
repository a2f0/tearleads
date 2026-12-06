/**
 * Renders the Rust / WASM Core view: head-to-head `@tearleads/crypto` (JS) vs
 * `@tearleads/core` (Rust WASM + Protobuf FFI) latency benchmarks, binary size,
 * and migration slice progress (`packages/performance/results/rust-core/benchmarks.json`).
 */

import type {
  RustCoreBenchmarkLedger,
  RustCoreOperationBenchmark,
  RustCoreRunEntry,
} from "./rustCore";
import { escapeHtml, formatIsoDate, GITHUB_REPO_URL } from "./web";

function formatMs(value: number): string {
  if (value >= 10) return `${value.toFixed(2)} ms`;
  return `${value.toFixed(3)} ms`;
}

function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatSpeedup(value: number): string {
  return `${value.toFixed(2)}×`;
}

export function rustCoreTabLabel(ledger: RustCoreBenchmarkLedger): string {
  const latest = ledger.runs.at(-1);
  if (!latest) return "Rust / WASM Core";
  return `Rust / WASM Core (${formatSpeedup(latest.geoMeanSpeedup)})`;
}

function kpiCard(input: {
  readonly dim: string;
  readonly label: string;
  readonly value: string;
  readonly badge?: string;
  readonly sub: string;
}): string {
  const badgeHtml = input.badge
    ? `<span class="badge badge-good">${escapeHtml(input.badge)}</span>`
    : "";
  return `<article class="kpi-card"><div class="kpi-head"><span class="kpi-dim">${escapeHtml(input.dim)}</span>${badgeHtml}</div><div class="kpi-label">${escapeHtml(input.label)}</div><div class="kpi-row"><strong class="kpi-val">${escapeHtml(input.value)}</strong></div><div class="kpi-sub">${escapeHtml(input.sub)}</div></article>`;
}

function renderKpis(latest: RustCoreRunEntry): string {
  const peak = latest.operations.reduce((best, op) =>
    op.speedup > best.speedup ? op : best,
  );
  const wiredCount = latest.operations.filter(
    (op) => op.activeBackend === "rust-wasm",
  ).length;
  const totalOps = latest.operations.length;
  const wiredSub =
    wiredCount === 0
      ? "benchmarked via @tearleads/core · awaiting codegen wiring"
      : `${formatSpeedup(latest.activeGeoMeanSpeedup)} active geo-mean speedup`;
  return [
    `<div class="kpi-grid">`,
    kpiCard({
      dim: "Geo-mean speedup",
      label: "Rust/WASM vs JS baseline",
      value: formatSpeedup(latest.geoMeanSpeedup),
      badge: `${formatSpeedup(latest.totalJsMs / Math.max(latest.totalRustWasmMs, 0.0001))} wall`,
      sub: `${formatMs(latest.totalJsMs)} JS → ${formatMs(latest.totalRustWasmMs)} WASM (${totalOps} ops)`,
    }),
    kpiCard({
      dim: "Peak gain",
      label: peak.label,
      value: formatSpeedup(peak.speedup),
      sub: `${formatMs(peak.jsBaselineMs)} → ${formatMs(peak.rustWasmMs)}`,
    }),
    kpiCard({
      dim: "WASM binary",
      label: "tearleads_wasm_bg.wasm",
      value: formatKb(latest.wasm.gzipBytes),
      sub: `gzip · ${formatKb(latest.wasm.rawBytes)} raw · opt-level=z + wasm-opt -Oz`,
    }),
    kpiCard({
      dim: "Active wiring",
      label: "@tearleads/crypto on Rust/WASM",
      value: `${wiredCount} / ${totalOps}`,
      sub: wiredSub,
    }),
    `</div>`,
  ].join("\n");
}

function renderBeforeAfterBars(
  operations: readonly RustCoreOperationBenchmark[],
): string {
  const rows = operations
    .map((op) => {
      const wasmPct = Math.max(
        1.5,
        Math.min(
          100,
          (op.rustWasmMs / Math.max(op.jsBaselineMs, 0.0001)) * 100,
        ),
      );
      const activePct = Math.max(
        1.5,
        Math.min(
          100,
          (op.activeCryptoMs / Math.max(op.jsBaselineMs, 0.0001)) * 100,
        ),
      );
      const showActiveSeparately = op.activeBackend === "rust-wasm";
      const activeRow = showActiveSeparately
        ? `<div class="core-bar-line"><span class="core-bar-tag">Active</span><div class="bar-track core-track"><span class="bar-fill" style="width:${activePct.toFixed(1)}%"></span></div><span class="core-bar-val">${escapeHtml(formatMs(op.activeCryptoMs))}</span></div>`
        : "";
      return [
        `<div class="core-op-row">`,
        `<div class="core-op-head">`,
        `<span class="core-op-name"><span class="hm-dim">${escapeHtml(op.slice)}</span> ${escapeHtml(op.label)}</span>`,
        `<span class="badge badge-good">${escapeHtml(formatSpeedup(op.speedup))} faster</span>`,
        `</div>`,
        `<div class="core-bar-line"><span class="core-bar-tag">JS</span><div class="bar-track core-track"><span class="bar-fill-test" style="width:100%"></span></div><span class="core-bar-val">${escapeHtml(formatMs(op.jsBaselineMs))}</span></div>`,
        `<div class="core-bar-line"><span class="core-bar-tag">WASM</span><div class="bar-track core-track"><span class="bar-fill" style="width:${wasmPct.toFixed(1)}%"></span></div><span class="core-bar-val">${escapeHtml(formatMs(op.rustWasmMs))}</span></div>`,
        activeRow,
        `</div>`,
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n");

  return [
    `<section class="panel" id="core-before-after">`,
    `<div class="panel-head">`,
    `<div><h3>Before (JS) vs After (Rust / WASM)</h3><p class="muted">Normalized per operation (JS baseline = 100%, lower is faster). Includes full Protobuf encode/decode and WASM FFI round-trip.</p></div>`,
    `<ul class="cb-key">`,
    `<li><svg class="cb-key-swatch" viewBox="0 0 22 6" aria-hidden="true"><line x1="0" y1="3" x2="22" y2="3" stroke="var(--chart-test)" stroke-width="5" stroke-linecap="round"/></svg>JS (@noble/post-quantum)</li>`,
    `<li><svg class="cb-key-swatch" viewBox="0 0 22 6" aria-hidden="true"><line x1="0" y1="3" x2="22" y2="3" stroke="var(--accent)" stroke-width="5" stroke-linecap="round"/></svg>Rust/WASM (@tearleads/core)</li>`,
    `</ul>`,
    `</div>`,
    `<div class="core-bars">${rows}</div>`,
    `</section>`,
  ].join("\n");
}

function renderOperationTable(latest: RustCoreRunEntry): string {
  const rows = latest.operations
    .map((op) => {
      const backendBadge =
        op.activeBackend === "rust-wasm"
          ? `<span class="badge badge-good">rust-wasm</span>`
          : `<span class="badge badge-neutral">js</span>`;
      return `<tr><td>${escapeHtml(op.slice)}</td><td>${escapeHtml(op.label)}</td><td class="num">${escapeHtml(formatMs(op.jsBaselineMs))}</td><td class="num">${escapeHtml(formatMs(op.rustWasmMs))}</td><td class="num">${escapeHtml(formatMs(op.activeCryptoMs))}</td><td class="num"><span class="badge badge-good">${escapeHtml(formatSpeedup(op.speedup))}</span></td><td>${backendBadge}</td></tr>`;
    })
    .join("\n");

  return [
    `<section class="panel" id="core-operations">`,
    `<div class="panel-head"><div><h3>Operation breakdown</h3><p class="muted">Median per-operation latency across ${latest.operations[0]?.samples ?? 0} samples on Bun ${escapeHtml(latest.runtime.bun)} (${escapeHtml(latest.runtime.platform)}/${escapeHtml(latest.runtime.arch)}${latest.runtime.cpu ? ` · ${escapeHtml(latest.runtime.cpu)}` : ""}).</p></div></div>`,
    `<div class="scroll-box"><table class="data-table">`,
    `<thead><tr><th>Slice</th><th>Operation</th><th class="num">JS baseline</th><th class="num">Rust / WASM</th><th class="num">Active crypto</th><th class="num">Speedup</th><th>Active backend</th></tr></thead>`,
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
      const wiredCount = run.operations.filter(
        (op) => op.activeBackend === "rust-wasm",
      ).length;
      return `<tr><td><code>${escapeHtml(run.id)}</code></td><td>${escapeHtml(formatIsoDate(run.recordedAt.slice(0, 10)))}</td><td>${revLink}</td><td>${prLink}</td><td class="num">${escapeHtml(formatKb(run.wasm.gzipBytes))}</td><td class="num">${escapeHtml(formatSpeedup(run.geoMeanSpeedup))}</td><td class="num">${wiredCount}/${run.operations.length}</td><td>${escapeHtml(run.label)}</td></tr>`;
    })
    .join("\n");

  return [
    `<section class="panel" id="core-history">`,
    `<div class="panel-head"><div><h3>Migration checkpoints (${runs.length})</h3><p class="muted">Recorded with <code>bun run perf:rust-core --record</code> into <code>packages/performance/results/rust-core/benchmarks.json</code>.</p></div></div>`,
    `<div class="scroll-box"><table class="data-table">`,
    `<thead><tr><th>Checkpoint</th><th>Date</th><th>Revision</th><th>PR</th><th class="num">WASM gzip</th><th class="num">Geo-mean</th><th class="num">Wired</th><th>Notes</th></tr></thead>`,
    `<tbody>${rows}</tbody>`,
    `</table></div>`,
    `</section>`,
  ].join("\n");
}

export function renderRustCoreView(ledger: RustCoreBenchmarkLedger): string {
  const latest = ledger.runs.at(-1);
  if (!latest) {
    return `<section class="section-core"><p class="muted">No Rust / WASM core benchmarks recorded yet.</p></section>`;
  }

  return [
    `<section class="section-core" aria-label="Rust / WASM Core benchmarks">`,
    renderKpis(latest),
    renderBeforeAfterBars(latest.operations),
    renderOperationTable(latest),
    renderRunHistory(ledger.runs),
    `</section>`,
  ].join("\n");
}
