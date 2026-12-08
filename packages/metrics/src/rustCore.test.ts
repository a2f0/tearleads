import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadRustCoreBenchmarks,
  RUST_CORE_BENCHMARK_SCHEMA_VERSION,
  type RustCoreBenchmarkLedger,
  type RustCoreOperationBenchmark,
} from "./rustCore";
import {
  renderRustCoreView,
  rustCoreSummary,
  rustCoreTabLabel,
} from "./rustCoreView";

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

function operation(
  overrides: Partial<RustCoreOperationBenchmark> & { readonly id: string },
): RustCoreOperationBenchmark {
  return {
    suite: "pqc",
    slice: "Test",
    label: overrides.id,
    unit: "ms",
    iterationsPerSample: 5,
    samples: 3,
    jsBaselineMs: 5,
    jsBaselineRunId: "000-baseline",
    rustWasmMs: 10,
    activeCryptoMs: 10,
    speedup: 0.5,
    activeSpeedup: 0.5,
    activeBackend: "rust-wasm",
    ...overrides,
  };
}

function ledgerOf(
  operations: readonly RustCoreOperationBenchmark[],
): RustCoreBenchmarkLedger {
  return {
    schemaVersion: RUST_CORE_BENCHMARK_SCHEMA_VERSION,
    updatedAt: "2026-12-06T00:00:00.000Z",
    runs: [
      {
        id: "001-fixture",
        label: "Fixture",
        recordedAt: "2026-12-06T00:00:00.000Z",
        revision: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        runtime: { bun: "1.4.3", platform: "darwin", arch: "arm64", cpu: null },
        wasm: { rawBytes: 100_000, gzipBytes: 40_000 },
        geoMeanSpeedup: 0.5,
        activeGeoMeanSpeedup: 0.5,
        totalJsMs: 5,
        totalRustWasmMs: 10,
        totalActiveMs: 10,
        suites: [
          { id: "pqc", label: "Post-quantum" },
          { id: "hash", label: "Hashing" },
          { id: "envelope", label: "Envelopes" },
        ],
        operations,
      },
    ],
  };
}

/** The on-disk shape of `ledgerOf`, with one operation field overridden. */
function ledgerFile(operationOverrides: Record<string, unknown>): unknown {
  const ledger = ledgerOf([operation({ id: "op" })]);
  return {
    ...ledger,
    runs: ledger.runs.map((run) => ({
      ...run,
      operations: run.operations.map((op) => ({
        ...op,
        ...operationOverrides,
      })),
    })),
  };
}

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
    expect(html).toContain('id="core-slices"');
    expect(html).toContain('id="core-before-after"');
    expect(html).toContain('id="core-operations"');
    expect(html).toContain('id="core-history"');
    expect(html).toContain("ML-DSA-87");
    expect(html).toContain("ML-KEM-1024");
  });

  test("the first two checkpoints keep their recorded numbers", async () => {
    const ledger = await loadRustCoreBenchmarks(benchmarksPath);
    const [baseline, wired] = ledger.runs;
    expect(baseline).toMatchObject({
      id: "000-pqc-core-baseline",
      geoMeanSpeedup: 9.07,
      totalJsMs: 106.7218,
      totalRustWasmMs: 9.3641,
    });
    expect(wired).toMatchObject({
      id: "001-pqc-wired",
      geoMeanSpeedup: 8.63,
      activeGeoMeanSpeedup: 8.8,
      totalActiveMs: 9.7181,
    });
    expect(wired?.operations.map((op) => op.rustWasmMs)).toEqual([
      0.5161, 0.9895, 0.3746, 7.5195, 0.1113, 0.1532, 0.1872,
    ]);
  });

  test("renders regression badges and proportional bars when WASM is slower than JS", () => {
    const html = renderRustCoreView(
      ledgerOf([operation({ id: "op.slow", label: "Slow WASM op" })]),
    );
    expect(html).toContain("badge badge-bad");
    expect(html).toContain("2.00× slower");
    expect(html).toContain('style="width:50.0%"');
    expect(html).toContain('style="width:100.0%"');
    expect(html).not.toContain("cold init");
  });

  test("renders WASM cold-init timing in KPI card and checkpoint history when present", () => {
    const base = ledgerOf([operation({ id: "op.fast", speedup: 4 })]);
    const ledger: RustCoreBenchmarkLedger = {
      ...base,
      runs: base.runs.map((run) => ({
        ...run,
        wasm: { ...run.wasm, initMs: 3.45 },
      })),
    };
    const html = renderRustCoreView(ledger);
    expect(html).toContain("cold init 3.450 ms");
    const history = html.slice(html.indexOf('id="core-history"'));
    expect(history).toContain(
      '<th class="num" title="Machine-local median WASM compile and init time">Cold init</th>',
    );
    expect(history).toContain('<td class="num">3.450 ms</td>');
  });

  test("groups operations by slice and marks JS-only ones as not yet migrated", () => {
    const ledger = ledgerOf([
      operation({
        id: "pqc.sign",
        label: "Sign",
        jsBaselineMs: 18,
        rustWasmMs: 1,
        activeCryptoMs: 1,
        speedup: 18,
        activeSpeedup: 18,
      }),
      operation({
        id: "hash.sha256",
        suite: "hash",
        label: "SHA-256 small",
        jsBaselineMs: 0.002,
        rustWasmMs: null,
        activeCryptoMs: 0.002,
        speedup: null,
        activeSpeedup: 1,
        activeBackend: "js",
      }),
      operation({
        id: "envelope.seal",
        suite: "envelope",
        label: "Seal",
        activeBackend: "rust-wasm",
      }),
      operation({
        id: "envelope.parse",
        suite: "envelope",
        label: "Parse",
        activeBackend: "js",
      }),
    ]);
    const html = renderRustCoreView(ledger);
    const [latest] = ledger.runs;
    if (!latest) throw new Error("missing run");

    // The wired count and the headline cover the whole run.
    expect(html).toContain('<strong class="kpi-val">2 / 4</strong>');
    expect(rustCoreSummary(latest)).toBe(
      "0.50× Rust/WASM crypto speedup across 3 compared operations (2 of 4 migrated)",
    );
    // One summary row per slice, in suite order, each with its own status.
    const slices = html.slice(
      html.indexOf('id="core-slices"'),
      html.indexOf('id="core-before-after"'),
    );
    expect(slices.indexOf("Post-quantum")).toBeLessThan(
      slices.indexOf("Hashing"),
    );
    expect(slices).toContain(
      '<td>Hashing</td><td class="num">1</td><td class="num">0 / 1</td>',
    );
    expect(slices).toContain(
      '<span class="badge badge-good">on Rust/WASM</span>',
    );
    expect(slices).toContain(
      '<span class="badge badge-neutral">not yet migrated</span>',
    );
    expect(slices).toContain(
      '<span class="badge badge-neutral">1 / 2 migrated</span>',
    );
    // A JS-only operation has no bars to compare and no invented speedup.
    const bars = html.slice(
      html.indexOf('id="core-before-after"'),
      html.indexOf('id="core-operations"'),
    );
    expect(bars).not.toContain("SHA-256 small");
    expect(bars).toContain(
      "1 operation not yet migrated: JS baseline recorded, no Rust arm to compare.",
    );
    const table = html.slice(html.indexOf('id="core-operations"'));
    expect(table).toContain(
      '<th colspan="7" scope="colgroup">Hashing · 0 / 1 on Rust/WASM</th>',
    );
    expect(table).toContain(
      '<td>SHA-256 small</td><td class="num">2.00 µs</td><td class="num">—</td><td class="num">2.00 µs</td><td class="num">—</td><td><span class="badge badge-neutral">js · not yet migrated</span></td>',
    );
    // Compared but not yet wired is plain "js": it has a Rust arm.
    expect(table).toContain('<span class="badge badge-neutral">js</span>');
  });

  test("a run with no Rust arm renders without a speedup", () => {
    const ledger = ledgerOf([
      operation({
        id: "hash.sha256",
        suite: "hash",
        rustWasmMs: null,
        speedup: null,
        activeSpeedup: 1,
        activeBackend: "js",
      }),
    ]);
    const html = renderRustCoreView(ledger);
    expect(html).toContain("No operation has a Rust arm yet");
    expect(html).toContain('<strong class="kpi-val">0 / 1</strong>');
    // No Rust arm means no speedup anywhere, not a neutral-looking 1.00×.
    expect(html).not.toContain("0.50×");
    expect(html).not.toContain("1.00×");
    expect(rustCoreTabLabel(ledger)).toBe("Rust / WASM Core");
    const [run] = ledger.runs;
    if (!run) throw new Error("missing run");
    expect(rustCoreSummary(run)).toBe(
      "1 crypto operations benchmarked ahead of their Rust/WASM migration",
    );
  });

  test("rejects malformed rust-core benchmark files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rust-core-test-"));
    try {
      let count = 0;
      const refusal = async (payload: unknown, message: string) => {
        const path = join(dir, `fixture-${count++}.json`);
        await writeFile(path, JSON.stringify(payload), "utf8");
        await expect(loadRustCoreBenchmarks(path)).rejects.toThrow(message);
      };
      const updatedAt = "2026-12-06T00:00:00.000Z";

      await refusal(
        { schemaVersion: 1, updatedAt, runs: [] },
        "Unsupported rust-core benchmark schemaVersion",
      );
      await refusal(
        {
          schemaVersion: RUST_CORE_BENCHMARK_SCHEMA_VERSION,
          updatedAt,
          runs: [],
        },
        "Expected non-empty runs array",
      );
      await refusal(ledgerFile({ unit: "us" }), "Expected unit 'ms'");
      await refusal(
        ledgerFile({ activeBackend: "native" }),
        "Expected 'js' or 'rust-wasm'",
      );
      await refusal(ledgerFile({ suite: "nope" }), "Unknown suite 'nope'");
      await refusal(
        ledgerFile({ jsBaselineRunId: undefined }),
        "Expected non-empty string",
      );
      // A Rust latency and its speedup are recorded together or not at all.
      await refusal(ledgerFile({ speedup: null }), "Expected finite number");
      await refusal(
        ledgerFile({ rustWasmMs: null, speedup: null }),
        "Expected a Rust arm for a migrated operation",
      );
      const ledger = ledgerOf([operation({ id: "op" })]);
      await refusal(
        {
          ...ledger,
          runs: ledger.runs.map((run) => ({ ...run, suites: [] })),
        },
        "Expected non-empty suites array",
      );
      await refusal(
        {
          ...ledger,
          runs: ledger.runs.map((run) => ({
            ...run,
            suites: [...run.suites, { id: "pqc", label: "Again" }],
          })),
        },
        "Duplicate suite 'pqc'",
      );

      const jsOnlyPath = join(dir, "js-only.json");
      await writeFile(
        jsOnlyPath,
        JSON.stringify(
          ledgerFile({ rustWasmMs: null, speedup: null, activeBackend: "js" }),
        ),
        "utf8",
      );
      const jsOnly = await loadRustCoreBenchmarks(jsOnlyPath);
      expect(jsOnly.runs[0]?.operations[0]).toMatchObject({
        rustWasmMs: null,
        speedup: null,
      });

      const withInitPath = join(dir, "with-init.json");
      const baseWithInit = ledgerOf([operation({ id: "op" })]);
      await writeFile(
        withInitPath,
        JSON.stringify({
          ...baseWithInit,
          runs: baseWithInit.runs.map((run) => ({
            ...run,
            wasm: { ...run.wasm, initMs: 11.5 },
          })),
        }),
        "utf8",
      );
      const loadedWithInit = await loadRustCoreBenchmarks(withInitPath);
      expect(loadedWithInit.runs[0]?.wasm.initMs).toBe(11.5);

      await refusal(
        {
          ...baseWithInit,
          runs: baseWithInit.runs.map((run) => ({
            ...run,
            wasm: { ...run.wasm, initMs: -0.5 },
          })),
        },
        "Expected non-negative finite number at",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
