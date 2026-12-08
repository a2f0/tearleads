import { describe, expect, test } from "bun:test";
import { loadLocalWasmTransport } from "@tearleads/core/bun";
import { formatFfiProfileReport, runFfiProfile } from "./ffiProfile";
import {
  formatNativeComparisonReport,
  loadNativeTransportOrThrow,
  runNativeComparison,
} from "./nativeBench";
import { runRustCoreBenchmarks } from "./runner";
import { hashSuite } from "./suites/hash";
import { measureWasmColdInit, readWasmMetrics } from "./wasmInit";

// Minimal valid WebAssembly module (magic + version only, 8 bytes).
const MINIMAL_WASM_BYTES = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
]);

describe("rustCore profiling modes (WASM init, FFI profile, native arm)", () => {
  test("measureWasmColdInit resets before each cycle and in finally on error", () => {
    let resets = 0;
    let inits = 0;
    const result = measureWasmColdInit(
      MINIMAL_WASM_BYTES,
      {
        resetSync: () => {
          resets += 1;
        },
        initSync: ({ module }) => {
          expect(module).toBeInstanceOf(WebAssembly.Module);
          inits += 1;
        },
      },
      3,
    );
    expect(inits).toBe(3);
    expect(resets).toBe(4);
    expect(result.compileMs).toBeGreaterThanOrEqual(0);
    expect(result.instantiateMs).toBeGreaterThanOrEqual(0);
    expect(result.totalInitMs).toBeGreaterThanOrEqual(0);

    let failedResets = 0;
    expect(() =>
      measureWasmColdInit(
        MINIMAL_WASM_BYTES,
        {
          resetSync: () => {
            failedResets += 1;
          },
          initSync: () => {
            throw new Error("boom");
          },
        },
        2,
      ),
    ).toThrow("boom");
    expect(failedResets).toBe(2);
  });

  test("readWasmMetrics measures the real built WASM bundle", async () => {
    const metrics = await readWasmMetrics(1);
    expect(metrics.rawBytes).toBeGreaterThan(0);
    expect(metrics.gzipBytes).toBeGreaterThan(0);
    expect(metrics.initMs).toBeGreaterThan(0);
    expect(metrics.coldInit.totalInitMs).toBe(metrics.initMs);
  });

  test("runFfiProfile decomposes all representative operations over WASM and native", async () => {
    const wasmTransport = await loadLocalWasmTransport();
    const wasmProfile = await runFfiProfile({
      transport: wasmTransport,
      transportKind: "wasm",
      samples: 1,
      iterationsOverride: 1,
    });
    expect(wasmProfile.entries).toHaveLength(7);
    for (const entry of wasmProfile.entries) {
      expect(entry.requestBytes).toBeGreaterThan(0);
      expect(entry.responseBytes).toBeGreaterThan(0);
      expect(entry.totalMs).toBeGreaterThanOrEqual(0);
      expect(entry.dispatchMs).toBeGreaterThanOrEqual(0);
      expect(entry.jsWrapperMs).toBeGreaterThanOrEqual(0);
      expect(entry.jsOverheadPct).toBeGreaterThanOrEqual(0);
      expect(entry.jsOverheadPct).toBeLessThanOrEqual(100);
    }
    const text = formatFfiProfileReport(wasmProfile);
    expect(text).toContain("FFI Overhead Decomposition (wasm, samples=1)");
    expect(text).toContain("Evaluate capabilities");
    expect(text).toContain("ViewModel touchSlices");

    const nativeTransport = loadNativeTransportOrThrow();
    const nativeProfile = await runFfiProfile({
      transport: nativeTransport,
      transportKind: "native",
      samples: 1,
      iterationsOverride: 1,
    });
    expect(nativeProfile.entries).toHaveLength(7);
    expect(formatFfiProfileReport(nativeProfile)).toContain(
      "FFI Overhead Decomposition (native, samples=1)",
    );
  });

  test("runNativeComparison benchmarks native RPC, direct AEAD, and direct SQLite", async () => {
    const smokeHashSuite = {
      ...hashSuite,
      prepare: async (ctx: {
        readonly transport: Awaited<ReturnType<typeof loadLocalWasmTransport>>;
      }) =>
        (await hashSuite.prepare(ctx)).map((op) => ({
          ...op,
          iterationsPerSample: 1,
          activeBackend: "js" as const,
        })),
    };
    const wasmRun = await runRustCoreBenchmarks({
      id: "native-smoke",
      label: "Native smoke",
      samples: 1,
      suites: [smokeHashSuite],
      jsBaselines: new Map(),
    });
    expect(wasmRun.wasm.initMs).toBeGreaterThan(0);

    const wasmTransport = await loadLocalWasmTransport();
    const nativeReport = await runNativeComparison({
      suites: [smokeHashSuite],
      wasmTransport,
      wasmOperations: wasmRun.operations,
      samples: 1,
      iterationsOverride: 1,
    });
    expect(nativeReport.rpcComparisons.length).toBeGreaterThan(0);
    expect(nativeReport.directAead).toHaveLength(4);
    expect(nativeReport.directSqlite).toHaveLength(4);

    const rendered = formatNativeComparisonReport(nativeReport);
    expect(rendered).toContain("Native @tearleads/core/native Comparison");
    expect(rendered).toContain("Direct Native Bulk AES-256-GCM");
    expect(rendered).toContain("Direct Native SQLite3MultipleCiphers");
  });
});
