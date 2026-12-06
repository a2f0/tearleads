import { describe, expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadRustCoreBenchmarks,
  RUST_CORE_BENCHMARK_SCHEMA_VERSION,
} from "./rustCore";
import { renderRustCoreView, rustCoreTabLabel } from "./rustCoreView";

const srcDir = dirname(fileURLToPath(import.meta.url));
const benchmarksPath = resolve(
  srcDir,
  "..",
  "..",
  "performance",
  "results",
  "rust-core",
  "benchmarks.json",
);

describe("rustCore metrics", () => {
  test("loads committed rust-core benchmarks and renders the view", async () => {
    const ledger = await loadRustCoreBenchmarks(benchmarksPath);
    expect(ledger.schemaVersion).toBe(RUST_CORE_BENCHMARK_SCHEMA_VERSION);
    expect(ledger.runs.length).toBeGreaterThanOrEqual(1);

    const latest = ledger.runs.at(-1);
    expect(latest).toBeDefined();
    expect(latest?.geoMeanSpeedup).toBeGreaterThan(1);
    expect(latest?.wasm.gzipBytes).toBeGreaterThan(0);

    const label = rustCoreTabLabel(ledger);
    expect(label).toContain("Rust / WASM Core");

    const html = renderRustCoreView(ledger);
    expect(html).toContain('id="core-before-after"');
    expect(html).toContain('id="core-operations"');
    expect(html).toContain('id="core-history"');
    expect(html).toContain("ML-DSA-87");
    expect(html).toContain("ML-KEM-1024");
  });
});
