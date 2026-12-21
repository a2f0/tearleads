import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  appendCheckpoint,
  attributionFromWasmSizeJson,
  ENGINE_WORKER_LEDGER_SCHEMA_VERSION,
  parseEngineWorkerLedger,
  validateBenchmarkReport,
} from "./ledger";
import { DEFAULT_TOP_CRATES, parseRecordArgs } from "./options";

const RESULTS_DIR = resolve(import.meta.dir, "../../results/engine-worker");

function sampleReport(revision = "abc1234"): Record<string, unknown> {
  return {
    schemaVersion: 1,
    recordedAt: "2026-12-20T00:00:00.000Z",
    revision,
    environment: { bunVersion: "1.4.3", platform: "darwin", arch: "arm64" },
    config: { coldRuns: 5 },
    browsers: [
      {
        browser: "chromium",
        browserVersion: "156.0",
        engineWorker: {
          coldInit: {},
          queries: {},
          transactions: {},
          memory: {},
        },
      },
    ],
    bundleSizes: {
      assets: [{ label: "engine-worker.js", rawBytes: 10, gzipBytes: 5 }],
      totals: { engineWorkerBundle: { rawBytes: 10, gzipBytes: 5 } },
    },
  };
}

function wasmSizeJson(hasNameSection = true): unknown {
  return {
    report: {
      rawBytes: 900,
      gzipBytes: 400,
      codeBytes: 600,
      hasNameSection,
      crateGroups: [
        {
          crateGroup: "loro_internal",
          functionCount: 3,
          bytes: 400,
          gzipBytes: 150,
          pctOfCode: 66.7,
        },
        {
          crateGroup: "std",
          functionCount: 2,
          bytes: 150,
          gzipBytes: 60,
          pctOfCode: 25,
        },
        {
          crateGroup: "core",
          functionCount: 1,
          bytes: 50,
          gzipBytes: 30,
          pctOfCode: 8.3,
        },
      ],
    },
    stripped: { rawBytes: 700, gzipBytes: 320, headroomGzipBytes: 10 },
  };
}

describe("engine-worker ledger", () => {
  test("parses the committed ledger and its baseline matches the original report", async () => {
    const path = resolve(RESULTS_DIR, "benchmarks.json");
    const ledger = parseEngineWorkerLedger(await readFile(path, "utf8"), path);
    expect(ledger.schemaVersion).toBe(ENGINE_WORKER_LEDGER_SCHEMA_VERSION);
    expect(ledger.checkpoints[0]?.id).toBe("000-baseline");
    const original = JSON.parse(
      await readFile(
        resolve(RESULTS_DIR, "cross-browser-baseline.json"),
        "utf8",
      ),
    );
    expect(ledger.checkpoints[0]?.benchmark).toEqual(original);
    const ids = ledger.checkpoints.map((checkpoint) => checkpoint.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const checkpoint of ledger.checkpoints.slice(1)) {
      expect(checkpoint.wasmSize?.core.artifact).toBe("tearleads_wasm_bg.wasm");
      expect(checkpoint.wasmSize?.engine.artifact).toBe(
        "tearleads_engine_wasm.wasm",
      );
    }
  });

  test("keeps the top crates with raw and gzip bytes from the stripped build", () => {
    const attribution = attributionFromWasmSizeJson(
      wasmSizeJson(),
      "engine",
      2,
      "engine.json",
    );
    expect(attribution).toEqual({
      artifact: "tearleads_engine_wasm.wasm",
      rawBytes: 700,
      gzipBytes: 320,
      codeBytes: 600,
      crates: [
        {
          crateGroup: "loro_internal",
          functionCount: 3,
          rawBytes: 400,
          gzipBytes: 150,
        },
        { crateGroup: "std", functionCount: 2, rawBytes: 150, gzipBytes: 60 },
      ],
    });
  });

  test("rejects WASM reports without symbols or per-crate gzip", () => {
    expect(() =>
      attributionFromWasmSizeJson(wasmSizeJson(false), "core", 5, "core.json"),
    ).toThrow("lacks symbols or stripped sizes");
    const bareReport = {
      hasNameSection: true,
      rawBytes: 1,
      gzipBytes: 1,
      codeBytes: 1,
      crateGroups: [{ crateGroup: "std", functionCount: 1, bytes: 1 }],
    };
    expect(() =>
      attributionFromWasmSizeJson(bareReport, "core", 5, "core.json"),
    ).toThrow("lacks symbols or stripped sizes");
    expect(() =>
      attributionFromWasmSizeJson(
        { report: bareReport, stripped: { rawBytes: 1, gzipBytes: 1 } },
        "core",
        5,
        "core.json",
      ),
    ).toThrow("gzipBytes");
  });

  test("appends checkpoints in order and refuses duplicate or malformed ids", () => {
    const first = appendCheckpoint(
      null,
      { id: "000-baseline", label: "Baseline", benchmark: sampleReport() },
      "2026-12-20T00:00:00.000Z",
    );
    const second = appendCheckpoint(
      first,
      { id: "001-next", label: "Next", pr: 12, benchmark: sampleReport("def") },
      "2026-12-21T00:00:00.000Z",
    );
    expect(second.checkpoints.map((checkpoint) => checkpoint.id)).toEqual([
      "000-baseline",
      "001-next",
    ]);
    expect(second.updatedAt).toBe("2026-12-21T00:00:00.000Z");
    expect(() =>
      appendCheckpoint(
        second,
        { id: "001-next", label: "Again", benchmark: sampleReport() },
        "now",
      ),
    ).toThrow("already recorded");
    expect(() =>
      appendCheckpoint(
        second,
        { id: "Next", label: "Bad", benchmark: sampleReport() },
        "now",
      ),
    ).toThrow("001-short-slug");
    const reparsed = parseEngineWorkerLedger(JSON.stringify(second), "ledger");
    expect(reparsed).toEqual(second);
  });

  test("validates the benchmark fields the metrics site reads", () => {
    expect(validateBenchmarkReport(sampleReport(), "bench")).toEqual(
      sampleReport(),
    );
    expect(() =>
      validateBenchmarkReport({ ...sampleReport(), browsers: [] }, "bench"),
    ).toThrow("browsers");
    expect(() =>
      validateBenchmarkReport({ ...sampleReport(), schemaVersion: 2 }, "bench"),
    ).toThrow("schemaVersion 1");
    expect(() =>
      validateBenchmarkReport(
        {
          ...sampleReport(),
          browsers: [{ browser: "webkit", browserVersion: "1" }],
        },
        "bench",
      ),
    ).toThrow("bench.browsers[0].engineWorker");
    expect(() =>
      validateBenchmarkReport({ ...sampleReport(), config: {} }, "bench"),
    ).toThrow("coldRuns");
  });
});

describe("parseRecordArgs", () => {
  test("resolves paths against the base directory and applies defaults", () => {
    const options = parseRecordArgs(
      ["--id", "001-x", "--label", "X", "--bench", "b.json", "--pr", "7"],
      "/work",
      "/repo/ledger.json",
    );
    expect(options).toEqual({
      help: false,
      id: "001-x",
      label: "X",
      pr: 7,
      benchPath: "/work/b.json",
      coreWasmPath: undefined,
      engineWasmPath: undefined,
      ledgerPath: "/repo/ledger.json",
      top: DEFAULT_TOP_CRATES,
    });
  });

  test("requires the identity flags and both WASM reports together", () => {
    expect(() => parseRecordArgs(["--id", "001-x"], "/w", "/l")).toThrow(
      "required",
    );
    expect(() =>
      parseRecordArgs(
        ["--id", "001-x", "--label", "X", "--bench", "b", "--core-wasm", "c"],
        "/w",
        "/l",
      ),
    ).toThrow("go together");
    expect(() => parseRecordArgs(["--bogus"], "/w", "/l")).toThrow(
      "Unknown argument",
    );
    expect(parseRecordArgs(["--help"], "/w", "/l").help).toBe(true);
    expect(
      parseRecordArgs(["--core-wasm", "c", "--help"], "/w", "/l").help,
    ).toBe(true);
  });
});
