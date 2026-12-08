import type { RustCoreOperationBenchmark, RustCoreRunEntry } from "./schema";

function formatMs(value: number): string {
  return value >= 0.01 ? value.toFixed(4) : value.toFixed(6);
}

function operationRow(op: RustCoreOperationBenchmark): string {
  const rust = op.rustWasmMs === null ? "-" : formatMs(op.rustWasmMs);
  const speedup = op.speedup === null ? "-" : `${op.speedup.toFixed(2)}x`;
  return `| ${op.label} | ${formatMs(op.jsBaselineMs)} | ${rust} | ${formatMs(op.activeCryptoMs)} | ${speedup} | ${op.activeBackend} |`;
}

/** A geometric mean over no operations is not a speedup of one. */
function geoMean(value: number, operationCount: number): string {
  return operationCount === 0 ? "n/a" : `${value.toFixed(2)}x`;
}

/** The run as plain text: a summary, then one table per suite. */
export function formatReport(entry: RustCoreRunEntry): string {
  const compared = entry.operations.filter((op) => op.rustWasmMs !== null);
  const migrated = entry.operations.filter(
    (op) => op.activeBackend === "rust-wasm",
  );
  const initSuffix =
    entry.wasm.initMs === undefined
      ? ""
      : `, cold init: ${entry.wasm.initMs.toFixed(2)} ms`;
  const lines = [
    `Rust/WASM Core Benchmark: ${entry.id} (${entry.label})`,
    `WASM size: ${(entry.wasm.gzipBytes / 1024).toFixed(1)} KB gzip (${(entry.wasm.rawBytes / 1024).toFixed(1)} KB raw)${initSuffix}`,
    `Active on rust-wasm: ${migrated.length} / ${entry.operations.length} operations`,
    `Geo-mean speedup (Rust/WASM vs JS, ${compared.length} compared operations): ${geoMean(entry.geoMeanSpeedup, compared.length)}`,
    `Active geo-mean speedup (${migrated.length} migrated operations): ${geoMean(entry.activeGeoMeanSpeedup, migrated.length)}`,
  ];
  for (const suite of entry.suites) {
    lines.push(
      "",
      `${suite.label} (${suite.id})`,
      "| Operation | JS baseline (ms) | Rust/WASM (ms) | Active crypto (ms) | Speedup | Backend |",
      "| --- | ---: | ---: | ---: | ---: | --- |",
      ...entry.operations
        .filter((op) => op.suite === suite.id)
        .map(operationRow),
    );
  }
  return lines.join("\n");
}
