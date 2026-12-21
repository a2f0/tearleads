import { describe, expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type EngineWorkerLedger,
  loadEngineWorkerLedger,
  parseEngineWorkerLedger,
} from "./engineWorker";
import {
  latestEngineWasmAsset,
  renderEngineWorkerSections,
} from "./engineWorkerView";

const srcDir = dirname(fileURLToPath(import.meta.url));
const ledgerPath = resolve(
  srcDir,
  "..",
  "..",
  "performance",
  "results",
  "engine-worker",
  "benchmarks.json",
);

function latency(medianMs: number): Record<string, number> {
  return {
    count: 5,
    minMs: medianMs,
    medianMs,
    meanMs: medianMs,
    p95Ms: medianMs * 1.5,
    maxMs: medianMs * 2,
  };
}

function browser(id: string, coldMs: number, memory: number | null) {
  return {
    browser: id,
    browserVersion: "1.0",
    persistence: "opfs-sahpool",
    engineWorker: {
      candidate: "engine-worker",
      coldInit: {
        open: latency(coldMs - 10),
        migrate: latency(10),
        total: latency(coldMs),
        tableCount: 76,
      },
      queries: {
        indexedLookup: latency(0.075),
        listDocuments: latency(0.2),
        readDocument: latency(0.15),
        searchDocuments: latency(0.8),
      },
      transactions: { saveDocumentTx: latency(15.2) },
      memory: {
        workerWasmLinearMemoryBytes: memory,
        workerWasmMemoryCount: memory === null ? null : 2,
        workerJsHeapUsedBytes: null,
        workerJsHeapTotalBytes: null,
        pageJsHeapUsedBytes: null,
        pageJsHeapTotalBytes: null,
        cdpPageJsHeapUsedBytes: memory === null ? null : 5_000_000,
        cdpPageJsHeapTotalBytes: null,
        cdpWorkerJsHeapUsedBytes: memory === null ? null : 4_000_000,
        cdpWorkerJsHeapTotalBytes: null,
      },
    },
  };
}

function checkpoint(
  id: string,
  stackGzip: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    label: `Checkpoint ${id}`,
    benchmark: {
      schemaVersion: 1,
      recordedAt: "2026-12-21T10:00:00.000Z",
      revision: "abcdef1234",
      environment: {
        bunVersion: "1.4.3",
        platform: "darwin",
        arch: "arm64",
        cpu: "Apple M2 Pro",
        loadAverage1m: 3.25,
      },
      config: {
        browsers: ["chromium", "webkit"],
        coldRuns: 5,
        queryOps: 200,
        txOps: 30,
        seedDocuments: 20,
        warmupOps: 5,
      },
      bundleSizes: {
        assets: [
          {
            label: "engine-worker.js",
            path: "x",
            rawBytes: 400_000,
            gzipBytes: 120_000,
          },
          {
            label: "tearleads_engine_wasm.wasm",
            path: "y",
            rawBytes: 7_000_000,
            gzipBytes: 2_400_000,
          },
        ],
        totals: {
          engineWorkerBundle: { rawBytes: 8_500_000, gzipBytes: stackGzip },
        },
      },
      browsers: [
        browser("chromium", 162, 10_289_152),
        browser("webkit", 285, null),
      ],
    },
    ...extra,
  };
}

const crateSizes = {
  core: {
    artifact: "tearleads_wasm_bg.wasm",
    rawBytes: 1_100_000,
    gzipBytes: 520_000,
    codeBytes: 900_000,
    crates: [
      {
        crateGroup: "fips204",
        functionCount: 40,
        rawBytes: 300_000,
        gzipBytes: 120_000,
      },
      {
        crateGroup: "std",
        functionCount: 90,
        rawBytes: 100_000,
        gzipBytes: 50_000,
      },
    ],
  },
  engine: {
    artifact: "tearleads_engine_wasm.wasm",
    rawBytes: 6_900_000,
    gzipBytes: 2_380_000,
    codeBytes: 5_000_000,
    crates: [
      {
        crateGroup: "loro_internal",
        functionCount: 900,
        rawBytes: 1_800_000,
        gzipBytes: 700_000,
      },
    ],
  },
};

function fixtureLedger(): EngineWorkerLedger {
  return parseEngineWorkerLedger(
    {
      schemaVersion: 1,
      updatedAt: "2026-12-21T12:00:00.000Z",
      checkpoints: [
        checkpoint("000-baseline", 3_050_000, { pr: 4097 }),
        checkpoint("001-shrink", 2_900_000, { wasmSize: crateSizes }),
      ],
    },
    "fixture",
  );
}

describe("engine-worker ledger", () => {
  test("loads the committed ledger with a baseline and per-crate sizes", async () => {
    const ledger = await loadEngineWorkerLedger(ledgerPath);
    expect(ledger.checkpoints[0]?.id).toBe("000-baseline");
    expect(ledger.checkpoints[0]?.browsers.map((b) => b.browser)).toEqual([
      "chromium",
      "firefox",
      "webkit",
    ]);
    const latest = ledger.checkpoints.at(-1);
    expect(ledger.checkpoints.length).toBeGreaterThanOrEqual(2);
    expect(latest?.wasmSize?.core.artifact).toBe("tearleads_wasm_bg.wasm");
    expect(latest?.wasmSize?.engine.artifact).toBe(
      "tearleads_engine_wasm.wasm",
    );
    expect(latest?.wasmSize?.engine.crates.length).toBeGreaterThan(0);
    expect(latestEngineWasmAsset(ledger)?.label).toBe(
      "tearleads_engine_wasm.wasm",
    );
  });

  test("parses checkpoints, carrying nullable memory and the load average", () => {
    const ledger = fixtureLedger();
    const [baseline, latest] = ledger.checkpoints;
    expect(baseline?.pr).toBe(4097);
    expect(baseline?.wasmSize).toBeUndefined();
    expect(latest?.loadAverage1m).toBe(3.25);
    expect(latest?.stack).toEqual({
      rawBytes: 8_500_000,
      gzipBytes: 2_900_000,
    });
    expect(latest?.browsers[1]?.memory.workerWasmLinearMemoryBytes).toBeNull();
    expect(latest?.browsers[0]?.queries.searchDocuments.medianMs).toBe(0.8);
  });

  test("rejects unknown schemas, duplicate ids, and malformed crates", () => {
    expect(() =>
      parseEngineWorkerLedger({ schemaVersion: 2, checkpoints: [] }, "x"),
    ).toThrow("Unsupported engine-worker ledger schemaVersion");
    expect(() =>
      parseEngineWorkerLedger(
        {
          schemaVersion: 1,
          updatedAt: "now",
          checkpoints: [checkpoint("000-a", 1), checkpoint("000-a", 2)],
        },
        "x",
      ),
    ).toThrow("Duplicate checkpoint id");
    const badCrates = {
      ...crateSizes,
      engine: { ...crateSizes.engine, crates: [{ crateGroup: "std" }] },
    };
    expect(() =>
      parseEngineWorkerLedger(
        {
          schemaVersion: 1,
          updatedAt: "now",
          checkpoints: [checkpoint("000-a", 1, { wasmSize: badCrates })],
        },
        "x",
      ),
    ).toThrow("functionCount");
  });
});

describe("renderEngineWorkerSections", () => {
  test("renders cross-browser latency, the stack trend, and both crate tables", () => {
    const html = renderEngineWorkerSections(fixtureLedger());
    expect(html).toContain('id="core-engine-worker"');
    expect(html).toContain("WebKit (Safari)");
    expect(html).toContain("9.81 MiB (2)");
    expect(html).toContain('<td class="num">N/A</td>');
    expect(html).toContain('title="p95 1.200 ms">0.800 ms</td>');
    expect(html).toContain('id="core-engine-stack"');
    expect(html).toContain("<code>001-shrink</code>");
    expect(html).toContain('<span class="badge badge-good">−146.5 KiB</span>');
    expect(html).toContain("3.25");
    expect(html).toContain('id="core-wasm-crates"');
    expect(html).toContain("<code>tearleads_wasm_bg.wasm</code>");
    expect(html).toContain("<code>tearleads_engine_wasm.wasm</code>");
    expect(html).toContain("<code>loro_internal</code>");
    expect(html).toContain("33.3%");
  });

  test("omits the crate panel until a checkpoint records WASM sizes", () => {
    const ledger = fixtureLedger();
    const html = renderEngineWorkerSections({
      ...ledger,
      checkpoints: ledger.checkpoints.slice(0, 1),
    });
    expect(html).toContain('id="core-engine-stack"');
    expect(html).not.toContain('id="core-wasm-crates"');
    expect(renderEngineWorkerSections({ ...ledger, checkpoints: [] })).toBe("");
  });

  test("formats sub-KiB stack deltas in bytes", () => {
    const tiny = parseEngineWorkerLedger(
      {
        schemaVersion: 1,
        updatedAt: "now",
        checkpoints: [
          checkpoint("000-a", 3_000_000),
          checkpoint("001-b", 3_000_040),
        ],
      },
      "tiny",
    );
    expect(renderEngineWorkerSections(tiny)).toContain(
      '<span class="badge badge-bad">+40 B</span>',
    );
  });
});
