import { isRecord, jsonRecord } from "../jsonRecord";
import {
  RUST_CORE_BENCHMARK_SCHEMA_VERSION,
  type RustCoreBenchmarkLedger,
  type RustCoreOperationBenchmark,
  type RustCoreRunEntry,
  type RustCoreSuiteInfo,
} from "./schema";
import { summarizeRunTotals } from "./stats";

function validateSuites(raw: unknown, path: string): RustCoreSuiteInfo[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`Expected non-empty suites at ${path}`);
  }
  const seen = new Set<string>();
  return raw.map((suite: unknown, index) => {
    const { id, label } = jsonRecord(suite);
    if (
      typeof id !== "string" ||
      typeof label !== "string" ||
      id.length === 0 ||
      label.length === 0
    ) {
      throw new Error(`Malformed suite at ${path}[${index}]`);
    }
    if (seen.has(id)) {
      throw new Error(`Duplicate suite '${id}' at ${path}[${index}]`);
    }
    seen.add(id);
    return { id, label };
  });
}

function validateOperation(
  op: unknown,
  suiteIds: ReadonlySet<string>,
  path: string,
): RustCoreOperationBenchmark {
  if (!isRecord(op)) {
    throw new Error(`Expected object at ${path}`);
  }
  const {
    id,
    suite,
    slice,
    label,
    unit,
    iterationsPerSample,
    samples,
    jsBaselineMs,
    jsBaselineRunId,
    rustWasmMs,
    activeCryptoMs,
    speedup,
    activeSpeedup,
    activeBackend,
  } = op;
  if (
    typeof id !== "string" ||
    typeof suite !== "string" ||
    typeof slice !== "string" ||
    typeof label !== "string" ||
    unit !== "ms" ||
    typeof iterationsPerSample !== "number" ||
    typeof samples !== "number" ||
    typeof jsBaselineMs !== "number" ||
    typeof jsBaselineRunId !== "string" ||
    typeof activeCryptoMs !== "number" ||
    typeof activeSpeedup !== "number" ||
    (activeBackend !== "js" && activeBackend !== "rust-wasm")
  ) {
    throw new Error(`Malformed operation benchmark at ${path}`);
  }
  if (!suiteIds.has(suite)) {
    throw new Error(`Unknown suite '${suite}' at ${path}`);
  }
  const base: Omit<RustCoreOperationBenchmark, "rustWasmMs" | "speedup"> = {
    id,
    suite,
    slice,
    label,
    unit,
    iterationsPerSample,
    samples,
    jsBaselineMs,
    jsBaselineRunId,
    activeCryptoMs,
    activeSpeedup,
    activeBackend,
  };
  if (rustWasmMs === null && speedup === null) {
    if (activeBackend === "rust-wasm") {
      throw new Error(`Migrated operation without a Rust arm at ${path}`);
    }
    return { ...base, rustWasmMs, speedup };
  }
  if (typeof rustWasmMs !== "number" || typeof speedup !== "number") {
    throw new Error(`Malformed Rust arm at ${path}`);
  }
  return { ...base, rustWasmMs, speedup };
}

function validateRunEntry(entry: unknown, path: string): RustCoreRunEntry {
  if (!isRecord(entry)) {
    throw new Error(`Expected object at ${path}`);
  }
  const {
    id,
    label,
    recordedAt,
    revision,
    runtime,
    wasm,
    operations: rawOps,
    suites: rawSuites,
    pr: rawPr,
  } = entry;
  if (
    typeof id !== "string" ||
    typeof label !== "string" ||
    typeof recordedAt !== "string" ||
    typeof revision !== "string" ||
    !isRecord(runtime) ||
    !isRecord(wasm) ||
    !Array.isArray(rawOps) ||
    rawOps.length === 0
  ) {
    throw new Error(`Malformed run entry at ${path}`);
  }
  const suites = validateSuites(rawSuites, `${path}.suites`);
  const suiteIds = new Set(suites.map((suite) => suite.id));
  const operations = rawOps.map((op, idx) =>
    validateOperation(op, suiteIds, `${path}.operations[${idx}]`),
  );
  const pr =
    typeof rawPr === "number" && Number.isInteger(rawPr) && rawPr > 0
      ? rawPr
      : undefined;
  const { bun, platform, arch, cpu } = runtime;
  const { rawBytes, gzipBytes, initMs } = wasm;
  if (
    typeof bun !== "string" ||
    typeof platform !== "string" ||
    typeof arch !== "string" ||
    typeof rawBytes !== "number" ||
    typeof gzipBytes !== "number"
  ) {
    throw new Error(`Malformed runtime/wasm metadata at ${path}`);
  }
  if (
    initMs !== undefined &&
    (typeof initMs !== "number" || !Number.isFinite(initMs) || initMs < 0)
  ) {
    throw new Error(`Malformed wasm.initMs at ${path}`);
  }
  return {
    id,
    label,
    recordedAt,
    revision,
    ...(pr === undefined ? {} : { pr }),
    runtime: {
      bun,
      platform,
      arch,
      cpu: typeof cpu === "string" && cpu.length > 0 ? cpu : null,
    },
    wasm: {
      rawBytes,
      gzipBytes,
      ...(initMs === undefined ? {} : { initMs }),
    },
    ...summarizeRunTotals(operations),
    suites,
    operations,
  };
}

export function parseExistingLedger(
  rawJson: string,
  sourcePath: string,
): RustCoreBenchmarkLedger {
  const parsed: unknown = JSON.parse(rawJson);
  if (!isRecord(parsed)) {
    throw new Error(`Invalid rust-core benchmark ledger at ${sourcePath}`);
  }
  const { schemaVersion, updatedAt, runs: rawRuns } = parsed;
  if (schemaVersion !== RUST_CORE_BENCHMARK_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported rust-core ledger schemaVersion in ${sourcePath}: ${String(schemaVersion)}`,
    );
  }
  if (typeof updatedAt !== "string" || !Array.isArray(rawRuns)) {
    throw new Error(`Malformed rust-core benchmark ledger at ${sourcePath}`);
  }
  const runs: RustCoreRunEntry[] = rawRuns.map((entry, idx) =>
    validateRunEntry(entry, `${sourcePath}.runs[${idx}]`),
  );
  return {
    schemaVersion: RUST_CORE_BENCHMARK_SCHEMA_VERSION,
    updatedAt,
    runs,
  };
}

/** A JavaScript latency and the run that measured it. */
export interface JsBaseline {
  readonly ms: number;
  readonly runId: string;
}

/**
 * Each operation's JavaScript baseline: its latency in the earliest run that
 * measured it on a JavaScript backend. `recordingRunId` is left out, since a
 * run being recorded again replaces its own earlier measurements.
 */
export function collectJsBaselines(
  ledger: RustCoreBenchmarkLedger | null,
  recordingRunId: string,
): ReadonlyMap<string, JsBaseline> {
  const baselines = new Map<string, JsBaseline>();
  for (const run of ledger?.runs ?? []) {
    if (run.id === recordingRunId) continue;
    for (const op of run.operations) {
      if (op.activeBackend === "js" && !baselines.has(op.id)) {
        baselines.set(op.id, { ms: op.activeCryptoMs, runId: run.id });
      }
    }
  }
  return baselines;
}

/**
 * Refuses a run id that names an earlier recorded run: only the latest run
 * can be recorded again, since later runs carry an earlier run's JavaScript
 * baselines. Checked before measuring, so a refused run costs nothing.
 */
export function assertRunCanBeRecorded(
  existing: RustCoreBenchmarkLedger | null,
  runId: string,
): void {
  const runs = existing?.runs ?? [];
  const index = runs.findIndex((run) => run.id === runId);
  if (index >= 0 && index !== runs.length - 1) {
    throw new Error(
      `Run '${runId}' is not the latest recorded run and cannot be replaced; record under a new id`,
    );
  }
}

/** Appends `entry`, or replaces the latest run when it has the same id. */
export function upsertBenchmarkRun(
  existing: RustCoreBenchmarkLedger | null,
  entry: RustCoreRunEntry,
): RustCoreBenchmarkLedger {
  assertRunCanBeRecorded(existing, entry.id);
  const runs = existing ? [...existing.runs] : [];
  if (runs.at(-1)?.id === entry.id) {
    runs[runs.length - 1] = entry;
  } else {
    runs.push(entry);
  }
  return {
    schemaVersion: RUST_CORE_BENCHMARK_SCHEMA_VERSION,
    updatedAt: entry.recordedAt,
    runs,
  };
}
