import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  measureBatchedOps,
  readWorkerLifecycleKind,
} from "./benchClientMemory";
import {
  formatBytes,
  formatMs,
  formatSpeedup,
  renderMarkdownReport,
} from "./benchmarkEngineWorkerMarkdown";
import {
  ALL_BROWSERS,
  type CandidateBrowserReport,
  type CrossBrowserBenchmarkReport,
  computeSpeedup,
  measureArtifactSizes,
  parseBenchmarkCliArgs,
  summarizeColdInit,
  summarizeLatencies,
} from "./benchmarkEngineWorkerReport";
import { buildMemoryProbeWorkerSource } from "./benchmarkEngineWorkerServer";

function sampleCandidate(
  candidate: "engine-worker" | "sqlite-worker",
  scale: number,
  includeHeap: boolean,
): CandidateBrowserReport {
  return {
    candidate,
    coldInit: {
      open: summarizeLatencies([100 * scale, 110 * scale, 120 * scale]),
      migrate: summarizeLatencies([20 * scale, 25 * scale, 30 * scale]),
      total: summarizeLatencies([120 * scale, 135 * scale, 150 * scale]),
      tableCount: candidate === "engine-worker" ? 74 : 62,
    },
    queries: {
      indexedLookup: summarizeLatencies([0.5 * scale, 0.7 * scale]),
      listDocuments: summarizeLatencies([1.2 * scale, 1.8 * scale]),
      readDocument: summarizeLatencies([3.0 * scale, 4.0 * scale]),
      searchDocuments: summarizeLatencies([1.5 * scale, 2.0 * scale]),
    },
    transactions: {
      saveDocumentTx: summarizeLatencies([6.0 * scale, 8.0 * scale]),
    },
    memory: {
      workerWasmLinearMemoryBytes: 16 * 1024 * 1024 * scale,
      workerWasmMemoryCount: candidate === "engine-worker" ? 2 : 1,
      workerJsHeapUsedBytes: includeHeap ? 4 * 1024 * 1024 : null,
      workerJsHeapTotalBytes: includeHeap ? 8 * 1024 * 1024 : null,
      pageJsHeapUsedBytes: includeHeap ? 10 * 1024 * 1024 : null,
      pageJsHeapTotalBytes: includeHeap ? 16 * 1024 * 1024 : null,
      cdpPageJsHeapUsedBytes: includeHeap ? 10 * 1024 * 1024 : null,
      cdpPageJsHeapTotalBytes: includeHeap ? 16 * 1024 * 1024 : null,
      cdpWorkerJsHeapUsedBytes: includeHeap ? 4 * 1024 * 1024 : null,
      cdpWorkerJsHeapTotalBytes: includeHeap ? 8 * 1024 * 1024 : null,
    },
  };
}

describe("benchmarkEngineWorker helpers", () => {
  it("computes latency statistics accurately for odd, even, and singleton samples", () => {
    const single = summarizeLatencies([4.25]);
    expect(single).toEqual({
      count: 1,
      minMs: 4.25,
      medianMs: 4.25,
      meanMs: 4.25,
      p95Ms: 4.25,
      maxMs: 4.25,
    });

    const stats = summarizeLatencies([10, 2, 4, 8, 6]);
    expect(stats).toEqual({
      count: 5,
      minMs: 2,
      medianMs: 6,
      meanMs: 6,
      p95Ms: 9.6,
      maxMs: 10,
    });

    const even = summarizeLatencies([1, 3, 5, 7]);
    expect(even.medianMs).toBe(4);
    expect(even.minMs).toBe(1);
    expect(even.maxMs).toBe(7);

    expect(() => summarizeLatencies([])).toThrow(/empty/i);
    expect(() => summarizeLatencies([-1])).toThrow(/non-negative/i);
    expect(() => summarizeLatencies([Number.NaN])).toThrow(/non-negative/i);
  });

  it("summarizes cold-init open, migrate, and total spans", () => {
    const summary = summarizeColdInit([
      { openMs: 100, migrateMs: 20, totalMs: 120, tableCount: 74 },
      { openMs: 140, migrateMs: 30, totalMs: 170, tableCount: 74 },
      { openMs: 120, migrateMs: 25, totalMs: 145, tableCount: 74 },
    ]);
    expect(summary.open.medianMs).toBe(120);
    expect(summary.migrate.medianMs).toBe(25);
    expect(summary.total.medianMs).toBe(145);
    expect(summary.tableCount).toBe(74);
    expect(() => summarizeColdInit([])).toThrow(/empty/i);
    expect(() =>
      summarizeColdInit([
        { openMs: 100, migrateMs: 20, totalMs: 120, tableCount: 74 },
        { openMs: 110, migrateMs: 25, totalMs: 135, tableCount: 55 },
      ]),
    ).toThrow(/Inconsistent migrated table counts/i);
  });

  it("computes speedups and formats values with clean null handling", () => {
    expect(computeSpeedup(10, 2.5)).toBe(4);
    expect(computeSpeedup(0, 0)).toBe(1);
    expect(computeSpeedup(1, 500)).toBe(0.01);
    expect(formatSpeedup(12, 4)).toBe("3.00x");
    expect(formatMs(null)).toBe("N/A");
    expect(formatMs(1.2345)).toBe("1.234 ms");
    expect(formatMs(12.345)).toBe("12.35 ms");
    expect(formatMs(123.45)).toBe("123.5 ms");
    expect(formatBytes(null)).toBe("N/A");
    expect(formatBytes(2048)).toBe("2.0 KiB");
    expect(formatBytes(2 * 1024 * 1024)).toBe("2.00 MiB");
  });

  it("parses CLI arguments and rejects invalid inputs", () => {
    const defaults = parseBenchmarkCliArgs([]);
    expect(defaults.browsers).toEqual([...ALL_BROWSERS]);
    expect(defaults.coldRuns).toBe(5);
    expect(defaults.queryOps).toBe(200);
    expect(defaults.txOps).toBe(30);
    expect(defaults.help).toBe(false);

    const parsed = parseBenchmarkCliArgs(
      [
        "--browsers",
        "webkit,chromium,webkit",
        "--cold-runs",
        "3",
        "--query-ops",
        "50",
        "--tx-ops",
        "25",
        "--seed-docs",
        "12",
        "--warmup-ops",
        "2",
        "--out-json",
        "out/report.json",
        "--out-md",
        "out/report.md",
      ],
      "/repo-root",
    );
    expect(parsed.browsers).toEqual(["webkit", "chromium"]);
    expect(parsed.coldRuns).toBe(3);
    expect(parsed.queryOps).toBe(50);
    expect(parsed.txOps).toBe(25);
    expect(parsed.seedDocuments).toBe(12);
    expect(parsed.warmupOps).toBe(2);
    expect(parsed.outJson).toBe("/repo-root/out/report.json");
    expect(parsed.outMd).toBe("/repo-root/out/report.md");

    expect(parseBenchmarkCliArgs(["--help"]).help).toBe(true);
    expect(() => parseBenchmarkCliArgs(["--browsers", "opera"])).toThrow(
      /Unsupported browser/i,
    );
    expect(() => parseBenchmarkCliArgs(["--cold-runs", "0"])).toThrow(
      /positive integer/i,
    );
    expect(() => parseBenchmarkCliArgs(["--unknown", "1"])).toThrow(
      /Unknown argument/i,
    );
  });

  it("measures raw and gzip sizes across worker and WASM artifacts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tearleads-bench-sizes-"));
    try {
      const files = {
        engineWorkerJs: join(dir, "engine-worker.js"),
        workerJs: join(dir, "worker.js"),
        sqliteWasm: join(dir, "sqlite3.wasm"),
        engineWasm: join(dir, "tearleads_engine_wasm.wasm"),
        coreWasm: join(dir, "tearleads_wasm_bg.wasm"),
        loroWasm: join(dir, "loro_wasm_bg.wasm"),
      };
      await Promise.all([
        writeFile(files.engineWorkerJs, "a".repeat(1000)),
        writeFile(files.workerJs, "b".repeat(800)),
        writeFile(files.sqliteWasm, "c".repeat(4000)),
        writeFile(files.engineWasm, "d".repeat(6000)),
        writeFile(files.coreWasm, "e".repeat(2000)),
        writeFile(files.loroWasm, "f".repeat(3000)),
      ]);
      const sizes = await measureArtifactSizes(files, dir);
      expect(sizes.assets).toHaveLength(6);
      expect(sizes.assets[0]?.path).toBe("engine-worker.js");
      expect(sizes.totals.engineWorkerBundle.rawBytes).toBe(11_000);
      expect(sizes.totals.sqliteWorkerOnly.rawBytes).toBe(4_800);
      expect(sizes.totals.sqliteWorkerPlusCoreWasm?.rawBytes).toBe(6_800);
      expect(sizes.totals.sqliteWorkerPlusCoreAndLoroWasm?.rawBytes).toBe(
        9_800,
      );
      expect(sizes.totals.engineWorkerBundle.gzipBytes).toBeGreaterThan(0);

      const minimal = await measureArtifactSizes(
        {
          engineWorkerJs: files.engineWorkerJs,
          workerJs: files.workerJs,
          sqliteWasm: files.sqliteWasm,
          engineWasm: files.engineWasm,
        },
        dir,
      );
      expect(minimal.assets).toHaveLength(4);
      expect(minimal.totals.sqliteWorkerPlusCoreWasm).toBeNull();
      expect(minimal.totals.sqliteWorkerPlusCoreAndLoroWasm).toBeNull();
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  it("renders a cross-browser Markdown report with N/A for unavailable heap metrics", () => {
    const report: CrossBrowserBenchmarkReport = {
      schemaVersion: 1,
      recordedAt: "2026-12-10T00:00:00.000Z",
      revision: "abc1234",
      environment: {
        bunVersion: "1.4.3",
        platform: "darwin",
        arch: "arm64",
        cpu: "Apple M-series",
      },
      config: {
        browsers: ["chromium", "firefox", "webkit"],
        coldRuns: 3,
        queryOps: 60,
        txOps: 30,
        seedDocuments: 20,
        warmupOps: 5,
      },
      bundleSizes: {
        assets: [
          {
            label: "engine-worker.js",
            path: "/engine-worker.js",
            rawBytes: 300_000,
            gzipBytes: 80_000,
          },
        ],
        totals: {
          engineWorkerBundle: { rawBytes: 5_000_000, gzipBytes: 1_500_000 },
          sqliteWorkerOnly: { rawBytes: 1_300_000, gzipBytes: 500_000 },
          sqliteWorkerPlusCoreWasm: { rawBytes: 2_900_000, gzipBytes: 980_000 },
          sqliteWorkerPlusCoreAndLoroWasm: {
            rawBytes: 4_500_000,
            gzipBytes: 1_600_000,
          },
        },
      },
      browsers: [
        {
          browser: "chromium",
          browserVersion: "145.0",
          persistence: "opfs-sahpool",
          engineWorker: sampleCandidate("engine-worker", 1, true),
          sqliteWorker: sampleCandidate("sqlite-worker", 2, true),
        },
        {
          browser: "webkit",
          browserVersion: "26.0",
          persistence: "opfs-sahpool",
          engineWorker: sampleCandidate("engine-worker", 1, false),
          sqliteWorker: sampleCandidate("sqlite-worker", 2, false),
        },
      ],
    };

    const md = renderMarkdownReport(report);
    expect(md).toContain("# Cross-Browser Engine Worker Benchmark");
    expect(md).toContain("Chromium");
    expect(md).toContain("WebKit (Safari)");
    expect(md).toContain("2.00x");
    expect(md).toContain("| N/A |");
    expect(md).toContain("Combined Totals");
  });

  it("prepends the memory-probe prelude without altering original worker code", () => {
    const wrapped = buildMemoryProbeWorkerSource("console.log('worker');");
    expect(wrapped).toContain("__tearleadsBenchProbe");
    expect(wrapped).toContain("new Proxy(OrigMemory");
    expect(wrapped.endsWith("console.log('worker');")).toBe(true);
  });

  it("batches operations with remainder handling and per-op averaging", async () => {
    const seenIndices: number[] = [];
    const samples = await measureBatchedOps(7, 3, async (index) => {
      seenIndices.push(index);
    });
    expect(seenIndices).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(samples).toHaveLength(3);
    for (const sample of samples) {
      expect(Number.isFinite(sample)).toBe(true);
      expect(sample).toBeGreaterThanOrEqual(0);
    }

    const oversizedBatch = await measureBatchedOps(2, 10, async () => {});
    expect(oversizedBatch).toHaveLength(1);
  });

  it("parses worker lifecycle replies and rejects malformed payloads", () => {
    expect(
      readWorkerLifecycleKind({ ok: true, payload: { kind: "opened" } }),
    ).toEqual({ kind: "opened" });
    expect(
      readWorkerLifecycleKind({
        ok: true,
        payload: { kind: "migrated", result: { tableCount: 74 } },
      }),
    ).toEqual({ kind: "migrated", tableCount: 74 });
    expect(
      readWorkerLifecycleKind({
        ok: true,
        payload: { kind: "migrated", result: {} },
      }),
    ).toEqual({ kind: "migrated" });
    expect(
      readWorkerLifecycleKind({ ok: false, payload: { kind: "opened" } }),
    ).toBeNull();
    expect(readWorkerLifecycleKind({ ok: true, payload: null })).toBeNull();
    expect(readWorkerLifecycleKind(null)).toBeNull();
    expect(readWorkerLifecycleKind("invalid")).toBeNull();
  });
});
