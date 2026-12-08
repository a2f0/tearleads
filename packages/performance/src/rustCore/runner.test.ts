import { describe, expect, test } from "bun:test";
import type { JsBaseline } from "./ledger";
import { assertRecordableSpecs, runRustCoreBenchmarks } from "./runner";
import type { BenchmarkSuite, OperationSpec } from "./suite";
import { BENCHMARK_SUITES } from "./suites";

function spec(
  overrides: Partial<OperationSpec> & { id: string },
): OperationSpec {
  return {
    group: "Group",
    label: overrides.id,
    iterationsPerSample: 1,
    activeBackend: "js",
    runActive: () => {},
    ...overrides,
  };
}

function suite(id: string, specs: readonly OperationSpec[]): BenchmarkSuite {
  return { id, label: id, prepare: async () => specs };
}

const NO_BASELINES: ReadonlyMap<string, JsBaseline> = new Map();

/**
 * One call per operation: this proves the suites run, not how fast. The
 * committed ledger carries the migrated baselines, so here every operation is
 * recorded as JavaScript-active and only has to run.
 */
function runEachOperationOnce(registered: BenchmarkSuite): BenchmarkSuite {
  return {
    ...registered,
    prepare: async (context) =>
      (await registered.prepare(context)).map(
        (operation): OperationSpec => ({
          ...operation,
          iterationsPerSample: 1,
          activeBackend: "js",
        }),
      ),
  };
}

describe("rustCore benchmark runner", () => {
  test("refuses specs the ledger could not record truthfully", () => {
    const check = (
      specs: readonly OperationSpec[],
      baselines = NO_BASELINES,
    ) => {
      const one = suite("one", specs);
      return () => assertRecordableSpecs([{ suite: one, specs }], baselines);
    };
    expect(check([])).toThrow("has no operations");
    const twice = suite("one", [spec({ id: "a" })]);
    expect(() =>
      assertRecordableSpecs(
        [
          { suite: twice, specs: [spec({ id: "a" })] },
          { suite: twice, specs: [spec({ id: "b" })] },
        ],
        NO_BASELINES,
      ),
    ).toThrow("Duplicate benchmark suite id 'one'");
    expect(check([spec({ id: "a" }), spec({ id: "a" })])).toThrow(
      "Duplicate benchmark operation id 'a'",
    );
    expect(check([spec({ id: "a", activeBackend: "rust-wasm" })])).toThrow(
      "declares no runRust arm",
    );
    const migrated = spec({
      id: "a",
      activeBackend: "rust-wasm",
      runRust: () => {},
    });
    // Never a silent self-baseline: the JavaScript latency must be on record.
    expect(check([migrated])).toThrow(
      "no recorded run measured it on JavaScript",
    );
    expect(
      check([migrated], new Map([["a", { ms: 4, runId: "000" }]])),
    ).not.toThrow();
    expect(check([spec({ id: "a" })])).not.toThrow();
  });

  test("records JS-only, compared, and migrated operations", async () => {
    const entry = await runRustCoreBenchmarks({
      id: "003-test",
      label: "Test",
      samples: 1,
      suites: [
        suite("one", [
          spec({ id: "js-only" }),
          spec({ id: "js-carried" }),
          spec({ id: "compared", runRust: () => {} }),
        ]),
        suite("two", [
          spec({
            id: "migrated",
            activeBackend: "rust-wasm",
            runRust: () => {},
          }),
        ]),
      ],
      jsBaselines: new Map([
        ["js-carried", { ms: 5, runId: "001-earlier" }],
        ["migrated", { ms: 9, runId: "000-first" }],
      ]),
    });
    expect(entry.suites).toEqual([
      { id: "one", label: "one" },
      { id: "two", label: "two" },
    ]);
    const byId = new Map(entry.operations.map((op) => [op.id, op]));
    const jsOnly = byId.get("js-only");
    expect(jsOnly?.rustWasmMs).toBeNull();
    expect(jsOnly?.speedup).toBeNull();
    // First measured here, so this run is its own baseline.
    expect(jsOnly?.jsBaselineRunId).toBe("003-test");
    expect(jsOnly?.jsBaselineMs).toBe(jsOnly?.activeCryptoMs ?? -1);
    expect(byId.get("js-carried")).toMatchObject({
      jsBaselineMs: 5,
      jsBaselineRunId: "001-earlier",
      suite: "one",
    });
    expect(typeof byId.get("compared")?.rustWasmMs).toBe("number");
    expect(byId.get("migrated")).toMatchObject({
      activeBackend: "rust-wasm",
      jsBaselineMs: 9,
      jsBaselineRunId: "000-first",
      suite: "two",
    });
    expect(entry.wasm.gzipBytes).toBeGreaterThan(0);
  });

  test("every registered suite prepares and each operation runs", async () => {
    const entry = await runRustCoreBenchmarks({
      id: "smoke",
      label: "Smoke",
      samples: 1,
      // One call each: this proves the suites run, not how fast.
      suites: BENCHMARK_SUITES.map(runEachOperationOnce),
      jsBaselines: NO_BASELINES,
    });
    expect(entry.suites.map((registered) => registered.id)).toEqual([
      "pqc",
      "hash",
      "identity",
      "envelope",
      "canonical",
      "transparency",
      "keying-document",
      "keying-container",
      "keying-principal",
      "keying-user-device",
      "client-engine",
    ]);
    const ids = entry.operations.map((op) => op.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const registered of entry.suites) {
      expect(entry.operations.some((op) => op.suite === registered.id)).toBe(
        true,
      );
    }
  });
});
