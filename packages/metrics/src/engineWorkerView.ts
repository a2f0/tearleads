/**
 * Engine-worker panels for the Rust / WASM Core tab: cross-browser
 * `/engine-worker.js` latency and memory, the combined worker stack size per
 * checkpoint, and crate-level size attribution for both WASM artifacts
 * (`packages/performance/results/engine-worker/benchmarks.json`).
 */

import type {
  EngineWorkerAsset,
  EngineWorkerBrowserResult,
  EngineWorkerCheckpoint,
  EngineWorkerLedger,
  LatencySummary,
  WasmArtifactAttribution,
} from "./engineWorker";
import { escapeHtml, formatIsoDate, GITHUB_REPO_URL } from "./web";

const BROWSER_NAMES: Readonly<Record<string, string>> = {
  chromium: "Chromium",
  firefox: "Firefox",
  webkit: "WebKit (Safari)",
};

const ENGINE_WASM = "tearleads_engine_wasm.wasm";

function formatLatency(ms: number): string {
  if (ms >= 100) return `${ms.toFixed(0)} ms`;
  if (ms >= 10) return `${ms.toFixed(1)} ms`;
  return `${ms.toFixed(3)} ms`;
}

function latencyCell(value: LatencySummary): string {
  return `<td class="num" title="p95 ${escapeHtml(formatLatency(value.p95Ms))}">${escapeHtml(formatLatency(value.medianMs))}</td>`;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function bytesCell(bytes: number | null): string {
  return `<td class="num">${bytes === null ? "N/A" : escapeHtml(formatBytes(bytes))}</td>`;
}

function browserName(id: string): string {
  return BROWSER_NAMES[id] ?? id;
}

function revisionLink(revision: string): string {
  return `<a href="${GITHUB_REPO_URL}/commit/${encodeURIComponent(revision)}"><code>${escapeHtml(revision.slice(0, 9))}</code></a>`;
}

function prLink(pr: number | undefined): string {
  return pr ? `<a href="${GITHUB_REPO_URL}/pull/${pr}">#${pr}</a>` : "—";
}

function barCell(value: number, max: number, className = "bar-fill"): string {
  const width = Math.max(1.5, Math.min(100, (value / Math.max(max, 1)) * 100));
  return `<td class="core-bar-cell"><div class="bar-track core-track"><span class="${className}" style="width:${width.toFixed(1)}%"></span></div></td>`;
}

function dataTable(head: string, body: string): string {
  return `<div class="scroll-box"><table class="data-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

/** A panel holding one table; `title` and `description` are trusted HTML. */
function tablePanel(input: {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly head: string;
  readonly body: string;
}): string {
  return `<section class="panel" id="${input.id}"><div class="panel-head"><div><h3>${input.title}</h3><p class="muted">${input.description}</p></div></div>${dataTable(input.head, input.body)}</section>`;
}

/** The shipped `tearleads_engine_wasm.wasm` size from the latest checkpoint. */
export function latestEngineWasmAsset(
  ledger: EngineWorkerLedger,
): EngineWorkerAsset | null {
  const latest = ledger.checkpoints.at(-1);
  return latest?.assets.find((asset) => asset.label === ENGINE_WASM) ?? null;
}

function renderBrowserRow(result: EngineWorkerBrowserResult): string {
  const { memory, queries } = result;
  const wasmMemory =
    memory.workerWasmLinearMemoryBytes === null
      ? "N/A"
      : `${formatBytes(memory.workerWasmLinearMemoryBytes)} (${memory.workerWasmMemoryCount ?? 0})`;
  return [
    `<tr><td>${escapeHtml(browserName(result.browser))} <span class="hm-dim">${escapeHtml(result.browserVersion)}</span></td>`,
    latencyCell(result.coldOpen),
    latencyCell(result.coldMigrate),
    latencyCell(result.coldTotal),
    latencyCell(queries.indexedLookup),
    latencyCell(queries.listDocuments),
    latencyCell(queries.searchDocuments),
    latencyCell(queries.readDocument),
    latencyCell(result.saveDocumentTx),
    `<td class="num">${escapeHtml(wasmMemory)}</td>`,
    bytesCell(memory.cdpPageJsHeapUsedBytes),
    bytesCell(memory.cdpWorkerJsHeapUsedBytes),
    `</tr>`,
  ].join("");
}

function renderCrossBrowser(latest: EngineWorkerCheckpoint): string {
  const load =
    latest.loadAverage1m === undefined
      ? ""
      : ` · load ${latest.loadAverage1m.toFixed(2)}`;
  return tablePanel({
    id: "core-engine-worker",
    title: "Engine worker across browsers",
    description: `Median (hover for p95) for <code>/engine-worker.js</code> on OPFS-SAHPool at <code>${escapeHtml(latest.id)}</code>: ${latest.coldRuns} fresh-profile cold opens (WASM compile + OPFS open, then the ${latest.browsers[0]?.tableCount ?? 0}-table migration), warm reads, and multi-statement write transactions. ${escapeHtml(latest.cpu ?? "unknown CPU")}${escapeHtml(load)}.`,
    head: `<th>Browser</th><th class="num">Cold open</th><th class="num">Migrate</th><th class="num">Cold total</th><th class="num">PK lookup</th><th class="num">List 20</th><th class="num">FTS5 search</th><th class="num">CRDT read</th><th class="num">Write tx</th><th class="num" title="Live WebAssembly.Memory in the worker (instances)">WASM memory</th><th class="num">CDP page heap</th><th class="num">CDP worker heap</th>`,
    body: latest.browsers.map(renderBrowserRow).join("\n"),
  });
}

function coldTotalFor(checkpoint: EngineWorkerCheckpoint, id: string): string {
  const result = checkpoint.browsers.find((entry) => entry.browser === id);
  return result ? formatLatency(result.coldTotal.medianMs) : "—";
}

function stackDelta(
  checkpoint: EngineWorkerCheckpoint,
  previous: EngineWorkerCheckpoint | undefined,
): string {
  if (!previous) return "—";
  const delta = checkpoint.stack.gzipBytes - previous.stack.gzipBytes;
  if (delta === 0) return "0";
  const sign = delta > 0 ? "+" : "−";
  const className = delta > 0 ? "badge badge-bad" : "badge badge-good";
  return `<span class="${className}">${sign}${escapeHtml(formatBytes(Math.abs(delta)))}</span>`;
}

function renderStackTrend(ledger: EngineWorkerLedger): string {
  const maxGzip = Math.max(
    ...ledger.checkpoints.map((checkpoint) => checkpoint.stack.gzipBytes),
  );
  const browsers = Object.keys(BROWSER_NAMES);
  const rows = ledger.checkpoints
    .map((checkpoint, idx) => {
      const previous = idx > 0 ? ledger.checkpoints[idx - 1] : undefined;
      const load =
        checkpoint.loadAverage1m === undefined
          ? "—"
          : checkpoint.loadAverage1m.toFixed(2);
      return [
        `<tr><td><code>${escapeHtml(checkpoint.id)}</code></td>`,
        `<td>${escapeHtml(formatIsoDate(checkpoint.recordedAt.slice(0, 10)))}</td>`,
        `<td>${revisionLink(checkpoint.revision)}</td><td>${prLink(checkpoint.pr)}</td>`,
        `<td class="num">${escapeHtml(formatBytes(checkpoint.stack.rawBytes))}</td>`,
        `<td class="num">${escapeHtml(formatBytes(checkpoint.stack.gzipBytes))}</td>`,
        barCell(checkpoint.stack.gzipBytes, maxGzip),
        `<td class="num">${stackDelta(checkpoint, previous)}</td>`,
        ...browsers.map(
          (id) =>
            `<td class="num">${escapeHtml(coldTotalFor(checkpoint, id))}</td>`,
        ),
        `<td class="num">${escapeHtml(load)}</td>`,
        `<td>${escapeHtml(checkpoint.label)}</td></tr>`,
      ].join("");
    })
    .join("\n");
  return tablePanel({
    id: "core-engine-stack",
    title: `Worker stack size by checkpoint (${ledger.checkpoints.length})`,
    description: `<code>engine-worker.js</code> + <code>sqlite3.wasm</code> + <code>${ENGINE_WASM}</code>, raw and gzip, with each browser's median cold open + migrate. Recorded with <code>bun run perf:engine-worker:record</code> into <code>packages/performance/results/engine-worker/benchmarks.json</code>; load is the host's 1-minute load average when the run started.`,
    head: `<th>Checkpoint</th><th>Date</th><th>Revision</th><th>PR</th><th class="num">Stack raw</th><th class="num">Stack gzip</th><th>Gzip</th><th class="num">Δ gzip</th>${browsers.map((id) => `<th class="num">${escapeHtml(browserName(id))} cold</th>`).join("")}<th class="num">Load</th><th>Notes</th>`,
    body: rows,
  });
}

function renderCrateTable(attribution: WasmArtifactAttribution): string {
  const maxRaw = Math.max(...attribution.crates.map((crate) => crate.rawBytes));
  const rows = attribution.crates
    .map((crate) => {
      const pct = (crate.rawBytes / Math.max(attribution.codeBytes, 1)) * 100;
      return `<tr><td><code>${escapeHtml(crate.crateGroup)}</code></td><td class="num">${crate.functionCount}</td><td class="num">${escapeHtml(formatBytes(crate.rawBytes))}</td><td class="num">${escapeHtml(formatBytes(crate.gzipBytes))}</td><td class="num">${pct.toFixed(1)}%</td>${barCell(crate.rawBytes, maxRaw)}</tr>`;
    })
    .join("\n");
  return [
    `<div class="core-suite">`,
    `<div class="core-op-head"><h4 class="core-suite-name"><code>${escapeHtml(attribution.artifact)}</code></h4><span class="badge badge-neutral">${escapeHtml(formatBytes(attribution.gzipBytes))} gzip · ${escapeHtml(formatBytes(attribution.rawBytes))} raw</span></div>`,
    dataTable(
      `<th>Crate / module</th><th class="num">Functions</th><th class="num">Code</th><th class="num">Gzip</th><th class="num">% code</th><th>Share</th>`,
      rows,
    ),
    `</div>`,
  ].join("\n");
}

function renderCrateBreakdown(ledger: EngineWorkerLedger): string {
  const latest = [...ledger.checkpoints]
    .reverse()
    .find((checkpoint) => checkpoint.wasmSize !== undefined);
  if (!latest?.wasmSize) return "";
  return [
    `<section class="panel" id="core-wasm-crates">`,
    `<div class="panel-head"><div><h3>WASM size by crate</h3><p class="muted">Largest crate groups in each WASM artifact at <code>${escapeHtml(latest.id)}</code>, from <code>bun run perf:wasm-size -- --symbols --json</code> (code-section bytes, and gzip of each group's function bodies compressed on their own). Artifact totals are the stripped, shipped-equivalent build.</p></div></div>`,
    `<div class="core-suites">`,
    renderCrateTable(latest.wasmSize.core),
    renderCrateTable(latest.wasmSize.engine),
    `</div>`,
    `</section>`,
  ].join("\n");
}

export function renderEngineWorkerSections(ledger: EngineWorkerLedger): string {
  const latest = ledger.checkpoints.at(-1);
  if (!latest) return "";
  return [
    renderCrossBrowser(latest),
    renderStackTrend(ledger),
    renderCrateBreakdown(ledger),
  ]
    .filter(Boolean)
    .join("\n");
}
