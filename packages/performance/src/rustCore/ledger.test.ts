import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { DEFAULT_LEDGER_PATH } from "./cli";
import {
  assertRunCanBeRecorded,
  collectJsBaselines,
  parseExistingLedger,
  upsertBenchmarkRun,
} from "./ledger";
import { RUST_CORE_BENCHMARK_SCHEMA_VERSION } from "./schema";
import { comparedOp, jsOnlyOp, runEntry } from "./testFixtures";

function ledgerJson(operation: Record<string, unknown>): string {
  const [run] = [runEntry("000-baseline", [comparedOp("a", 8, 1, 8)])];
  return JSON.stringify({
    schemaVersion: RUST_CORE_BENCHMARK_SCHEMA_VERSION,
    updatedAt: "now",
    runs: [{ ...run, operations: [{ ...run?.operations[0], ...operation }] }],
  });
}

describe("rustCore benchmark ledger", () => {
  test("the committed ledger parses and keeps its recorded PQC numbers", async () => {
    const ledger = parseExistingLedger(
      await readFile(DEFAULT_LEDGER_PATH, "utf8"),
      DEFAULT_LEDGER_PATH,
    );
    const [baseline, wired] = ledger.runs;
    expect(baseline?.id).toBe("000-pqc-core-baseline");
    expect(baseline?.geoMeanSpeedup).toBe(9.07);
    expect(baseline?.activeGeoMeanSpeedup).toBe(1);
    expect(baseline?.totalJsMs).toBe(106.7218);
    expect(baseline?.totalRustWasmMs).toBe(9.3641);
    expect(wired?.id).toBe("001-pqc-wired");
    expect(wired?.geoMeanSpeedup).toBe(8.63);
    expect(wired?.activeGeoMeanSpeedup).toBe(8.8);
    expect(wired?.totalActiveMs).toBe(9.7181);
    for (const op of wired?.operations ?? []) {
      expect(op.suite).toBe("pqc");
      expect(op.jsBaselineRunId).toBe("000-pqc-core-baseline");
    }
  });

  test("appends runs, and replaces only the latest", () => {
    const first = runEntry("000-baseline", [comparedOp("a", 8, 1, 8)]);
    const ledger = upsertBenchmarkRun(null, first);
    expect(ledger.schemaVersion).toBe(RUST_CORE_BENCHMARK_SCHEMA_VERSION);
    expect(ledger.runs).toHaveLength(1);

    const relabelled = upsertBenchmarkRun(ledger, {
      ...first,
      label: "Updated Baseline",
    });
    expect(relabelled.runs).toHaveLength(1);
    expect(relabelled.runs[0]?.label).toBe("Updated Baseline");

    const appended = upsertBenchmarkRun(relabelled, {
      ...first,
      id: "001-wired",
    });
    expect(appended.runs.map((run) => run.id)).toEqual([
      "000-baseline",
      "001-wired",
    ]);
    // Later runs carry the first run's baselines, so it can no longer change.
    expect(() => upsertBenchmarkRun(appended, first)).toThrow(
      "cannot be replaced",
    );
    // The same refusal is available before anything is measured.
    expect(() => assertRunCanBeRecorded(appended, "000-baseline")).toThrow(
      "cannot be replaced",
    );
    expect(() => assertRunCanBeRecorded(appended, "001-wired")).not.toThrow();
    expect(() => assertRunCanBeRecorded(appended, "002-new")).not.toThrow();
    expect(() => assertRunCanBeRecorded(null, "000-baseline")).not.toThrow();

    const reparsed = parseExistingLedger(
      JSON.stringify(appended),
      "benchmarks.json",
    );
    expect(reparsed).toEqual(appended);

    const withPr = upsertBenchmarkRun(null, { ...first, pr: 4943 });
    expect(
      parseExistingLedger(JSON.stringify(withPr), "benchmarks.json"),
    ).toEqual(withPr);

    const withInit = upsertBenchmarkRun(null, {
      ...first,
      wasm: { ...first.wasm, initMs: 9.25 },
    });
    expect(
      parseExistingLedger(JSON.stringify(withInit), "benchmarks.json").runs[0]
        ?.wasm.initMs,
    ).toBe(9.25);
    expect(() =>
      parseExistingLedger(
        JSON.stringify({
          ...withInit,
          runs: [{ ...first, wasm: { ...first.wasm, initMs: -1 } }],
        }),
        "benchmarks.json",
      ),
    ).toThrow("Malformed wasm.initMs");
  });

  test("a JS baseline comes from the earliest run that measured JavaScript", () => {
    const ledger = {
      schemaVersion: RUST_CORE_BENCHMARK_SCHEMA_VERSION,
      updatedAt: "now",
      runs: [
        runEntry("000-baseline", [comparedOp("pqc.sign", 18, 1, 18)]),
        runEntry("001-wired", [
          comparedOp("pqc.sign", 18, 1, 1, "rust-wasm"),
          jsOnlyOp("hash.sha256", 4),
        ]),
        runEntry("002-later", [
          comparedOp("pqc.sign", 18, 1, 1, "rust-wasm"),
          jsOnlyOp("hash.sha256", 4, 5),
          jsOnlyOp("hash.hmac", 7),
        ]),
      ],
    };
    const baselines = collectJsBaselines(ledger, "003-next");
    // Not the first run blindly: each operation's own first JavaScript run.
    expect(baselines.get("pqc.sign")).toEqual({
      ms: 18,
      runId: "000-baseline",
    });
    expect(baselines.get("hash.sha256")).toEqual({ ms: 4, runId: "001-wired" });
    expect(baselines.get("hash.hmac")).toEqual({ ms: 7, runId: "002-later" });
    expect(baselines.has("never.measured")).toBe(false);

    // A run recorded again replaces its own measurements, so it is not a source.
    const rerecording = collectJsBaselines(ledger, "002-later");
    expect(rerecording.has("hash.hmac")).toBe(false);
    expect(rerecording.get("hash.sha256")?.runId).toBe("001-wired");
    expect(collectJsBaselines(null, "000-baseline").size).toBe(0);
  });

  test("refuses a ledger it cannot read truthfully", () => {
    expect(() => parseExistingLedger("<<< conflict", "ledger")).toThrow();
    expect(() =>
      parseExistingLedger(
        JSON.stringify({ schemaVersion: 1, updatedAt: "now", runs: [] }),
        "ledger",
      ),
    ).toThrow("Unsupported rust-core ledger schemaVersion");
    expect(() =>
      parseExistingLedger(
        JSON.stringify({
          schemaVersion: RUST_CORE_BENCHMARK_SCHEMA_VERSION,
          updatedAt: "now",
          runs: [{ id: "bad" }],
        }),
        "ledger",
      ),
    ).toThrow("Malformed run entry");
    const [run] = [runEntry("000-baseline", [comparedOp("a", 8, 1, 8)])];
    const withSuites = (suites: unknown) =>
      JSON.stringify({
        schemaVersion: RUST_CORE_BENCHMARK_SCHEMA_VERSION,
        updatedAt: "now",
        runs: [{ ...run, suites }],
      });
    expect(() =>
      parseExistingLedger(
        withSuites([
          { id: "pqc", label: "One" },
          { id: "pqc", label: "Two" },
        ]),
        "l",
      ),
    ).toThrow("Duplicate suite 'pqc'");
    expect(() =>
      parseExistingLedger(withSuites([{ id: "", label: "Empty" }]), "l"),
    ).toThrow("Malformed suite");
    expect(() =>
      parseExistingLedger(ledgerJson({ suite: "nope" }), "l"),
    ).toThrow("Unknown suite 'nope'");
    expect(() =>
      parseExistingLedger(ledgerJson({ jsBaselineRunId: undefined }), "l"),
    ).toThrow("Malformed operation benchmark");
    // A Rust latency and its speedup are recorded together or not at all.
    expect(() =>
      parseExistingLedger(ledgerJson({ speedup: null }), "l"),
    ).toThrow("Malformed Rust arm");
    expect(() =>
      parseExistingLedger(
        ledgerJson({
          rustWasmMs: null,
          speedup: null,
          activeBackend: "rust-wasm",
        }),
        "l",
      ),
    ).toThrow("Migrated operation without a Rust arm");
    expect(
      parseExistingLedger(ledgerJson({ rustWasmMs: null, speedup: null }), "l")
        .runs[0]?.operations[0]?.rustWasmMs,
    ).toBeNull();
  });
});
