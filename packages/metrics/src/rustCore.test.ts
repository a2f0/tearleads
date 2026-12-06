import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadRustCoreBenchmarks,
  RUST_CORE_BENCHMARK_SCHEMA_VERSION,
  type RustCoreBenchmarkLedger,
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
    expect(Number.isFinite(latest?.geoMeanSpeedup)).toBe(true);
    expect(latest?.geoMeanSpeedup ?? 0).toBeGreaterThan(0);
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

  test("renders regression badges and proportional bars when WASM is slower than JS", () => {
    const ledger: RustCoreBenchmarkLedger = {
      schemaVersion: RUST_CORE_BENCHMARK_SCHEMA_VERSION,
      updatedAt: "2026-12-06T00:00:00.000Z",
      runs: [
        {
          id: "001-regression",
          label: "Regression fixture",
          recordedAt: "2026-12-06T00:00:00.000Z",
          revision: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          runtime: {
            bun: "1.4.3",
            platform: "darwin",
            arch: "arm64",
            cpu: null,
          },
          wasm: { rawBytes: 100_000, gzipBytes: 40_000 },
          geoMeanSpeedup: 0.5,
          activeGeoMeanSpeedup: 0.5,
          totalJsMs: 5,
          totalRustWasmMs: 10,
          totalActiveMs: 10,
          operations: [
            {
              id: "op.slow",
              slice: "Test",
              label: "Slow WASM op",
              unit: "ms",
              iterationsPerSample: 5,
              samples: 3,
              jsBaselineMs: 5,
              rustWasmMs: 10,
              activeCryptoMs: 10,
              speedup: 0.5,
              activeSpeedup: 0.5,
              activeBackend: "rust-wasm",
            },
          ],
        },
      ],
    };

    const html = renderRustCoreView(ledger);
    expect(html).toContain("badge badge-bad");
    expect(html).toContain("2.00× slower");
    expect(html).toContain('style="width:50.0%"');
    expect(html).toContain('style="width:100.0%"');
  });

  test("rejects malformed rust-core benchmark files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rust-core-test-"));
    try {
      const writeFixture = async (name: string, payload: unknown) => {
        const path = join(dir, name);
        await writeFile(path, JSON.stringify(payload), "utf8");
        return path;
      };

      const badSchema = await writeFixture("bad-schema.json", {
        schemaVersion: 2,
        updatedAt: "2026-12-06T00:00:00.000Z",
        runs: [],
      });
      await expect(loadRustCoreBenchmarks(badSchema)).rejects.toThrow(
        "Unsupported rust-core benchmark schemaVersion",
      );

      const emptyRuns = await writeFixture("empty-runs.json", {
        schemaVersion: 1,
        updatedAt: "2026-12-06T00:00:00.000Z",
        runs: [],
      });
      await expect(loadRustCoreBenchmarks(emptyRuns)).rejects.toThrow(
        "Expected non-empty runs array",
      );

      const badUnit = await writeFixture("bad-unit.json", {
        schemaVersion: 1,
        updatedAt: "2026-12-06T00:00:00.000Z",
        runs: [
          {
            id: "r1",
            label: "Run",
            recordedAt: "2026-12-06T00:00:00.000Z",
            revision: "abc",
            runtime: { bun: "1.4.3", platform: "darwin", arch: "arm64" },
            wasm: { rawBytes: 1, gzipBytes: 1 },
            geoMeanSpeedup: 1,
            activeGeoMeanSpeedup: 1,
            totalJsMs: 1,
            totalRustWasmMs: 1,
            totalActiveMs: 1,
            operations: [
              {
                id: "op",
                slice: "S",
                label: "L",
                unit: "us",
                iterationsPerSample: 1,
                samples: 1,
                jsBaselineMs: 1,
                rustWasmMs: 1,
                activeCryptoMs: 1,
                speedup: 1,
                activeSpeedup: 1,
                activeBackend: "js",
              },
            ],
          },
        ],
      });
      await expect(loadRustCoreBenchmarks(badUnit)).rejects.toThrow(
        "Expected unit 'ms'",
      );

      const badBackend = await writeFixture("bad-backend.json", {
        schemaVersion: 1,
        updatedAt: "2026-12-06T00:00:00.000Z",
        runs: [
          {
            id: "r1",
            label: "Run",
            recordedAt: "2026-12-06T00:00:00.000Z",
            revision: "abc",
            runtime: { bun: "1.4.3", platform: "darwin", arch: "arm64" },
            wasm: { rawBytes: 1, gzipBytes: 1 },
            geoMeanSpeedup: 1,
            activeGeoMeanSpeedup: 1,
            totalJsMs: 1,
            totalRustWasmMs: 1,
            totalActiveMs: 1,
            operations: [
              {
                id: "op",
                slice: "S",
                label: "L",
                unit: "ms",
                iterationsPerSample: 1,
                samples: 1,
                jsBaselineMs: 1,
                rustWasmMs: 1,
                activeCryptoMs: 1,
                speedup: 1,
                activeSpeedup: 1,
                activeBackend: "native",
              },
            ],
          },
        ],
      });
      await expect(loadRustCoreBenchmarks(badBackend)).rejects.toThrow(
        "Expected 'js' or 'rust-wasm'",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
