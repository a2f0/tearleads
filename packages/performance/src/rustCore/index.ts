import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { loadLocalWasmTransport } from "@tearleads/core/bun";
import { parseCliArgs } from "./cli";
import { formatFfiProfileReport, runFfiProfile } from "./ffiProfile";
import {
  assertRunCanBeRecorded,
  collectJsBaselines,
  parseExistingLedger,
  upsertBenchmarkRun,
} from "./ledger";
import {
  formatNativeComparisonReport,
  loadNativeTransportOrThrow,
  runNativeComparison,
} from "./nativeBench";
import { formatReport } from "./report";
import { runRustCoreBenchmarks } from "./runner";
import type { RustCoreBenchmarkLedger } from "./schema";
import type { BenchmarkSuite } from "./suite";
import { BENCHMARK_SUITES } from "./suites";
import { readWasmMetrics } from "./wasmInit";

async function readExistingLedger(
  path: string,
): Promise<RustCoreBenchmarkLedger | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return null;
    }
    throw error;
  }
  return parseExistingLedger(raw, path);
}

function selectSuites(suiteIds: readonly string[]): readonly BenchmarkSuite[] {
  if (suiteIds.length === 0) return BENCHMARK_SUITES;
  const known = BENCHMARK_SUITES.map((suite) => suite.id);
  for (const id of suiteIds) {
    if (!known.includes(id)) {
      throw new Error(
        `Unknown suite '${id}'; expected one of ${known.join(", ")}`,
      );
    }
  }
  return BENCHMARK_SUITES.filter((suite) => suiteIds.includes(suite.id));
}

async function runFfiProfileMode(options: {
  readonly samples: number;
  readonly includeNative: boolean;
}): Promise<void> {
  const wasmMetrics = await readWasmMetrics(Math.min(options.samples, 5));
  console.log(
    `WASM size: ${(wasmMetrics.gzipBytes / 1024).toFixed(1)} KB gzip (${(wasmMetrics.rawBytes / 1024).toFixed(1)} KB raw), cold init: ${wasmMetrics.coldInit.totalInitMs.toFixed(2)} ms (compile ${wasmMetrics.coldInit.compileMs.toFixed(2)} ms + instantiate ${wasmMetrics.coldInit.instantiateMs.toFixed(2)} ms)`,
  );
  const wasmTransport = await loadLocalWasmTransport();
  const wasmProfile = await runFfiProfile({
    transport: wasmTransport,
    transportKind: "wasm",
    samples: options.samples,
  });
  console.log(`\n${formatFfiProfileReport(wasmProfile)}`);

  if (options.includeNative) {
    const nativeTransport = loadNativeTransportOrThrow();
    const nativeProfile = await runFfiProfile({
      transport: nativeTransport,
      transportKind: "native",
      samples: options.samples,
    });
    console.log(`\n${formatFfiProfileReport(nativeProfile)}`);
  }
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.ffiProfile) {
    await runFfiProfileMode({
      samples: options.samples,
      includeNative: options.native,
    });
    return;
  }

  const existing = await readExistingLedger(options.outputPath);
  if (options.record) assertRunCanBeRecorded(existing, options.id);

  const selectedSuites = selectSuites(options.suiteIds);
  const entry = await runRustCoreBenchmarks({
    id: options.id,
    label: options.label,
    samples: options.samples,
    ...(options.pr === undefined ? {} : { pr: options.pr }),
    suites: selectedSuites,
    jsBaselines: collectJsBaselines(existing, options.id),
  });

  console.log(formatReport(entry));

  if (options.native) {
    const wasmTransport = await loadLocalWasmTransport();
    const nativeReport = await runNativeComparison({
      suites: selectedSuites,
      wasmTransport,
      wasmOperations: entry.operations,
      samples: options.samples,
    });
    console.log(`\n${formatNativeComparisonReport(nativeReport)}`);
  }

  if (options.record) {
    const updated = upsertBenchmarkRun(existing, entry);
    await mkdir(dirname(options.outputPath), { recursive: true });
    await writeFile(
      options.outputPath,
      `${JSON.stringify(updated, null, 2)}\n`,
      "utf8",
    );
    console.log(`\nRecorded run '${entry.id}' to ${options.outputPath}`);
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
