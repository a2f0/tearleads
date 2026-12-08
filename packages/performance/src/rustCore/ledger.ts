import {
  RUST_CORE_BENCHMARK_SCHEMA_VERSION,
  type RustCoreBenchmarkLedger,
  type RustCoreOperationBenchmark,
  type RustCoreRunEntry,
  type RustCoreSuiteInfo,
} from "./schema";
import { summarizeRunTotals } from "./stats";

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateSuites(raw: unknown, path: string): RustCoreSuiteInfo[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`Expected non-empty suites at ${path}`);
  }
  const seen = new Set<string>();
  return raw.map((suite: unknown, index) => {
    const id = isObject(suite) ? Reflect.get(suite, "id") : undefined;
    const label = isObject(suite) ? Reflect.get(suite, "label") : undefined;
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
  if (!isObject(op)) {
    throw new Error(`Expected object at ${path}`);
  }
  const id = Reflect.get(op, "id");
  const suite = Reflect.get(op, "suite");
  const slice = Reflect.get(op, "slice");
  const label = Reflect.get(op, "label");
  const unit = Reflect.get(op, "unit");
  const iterationsPerSample = Reflect.get(op, "iterationsPerSample");
  const samples = Reflect.get(op, "samples");
  const jsBaselineMs = Reflect.get(op, "jsBaselineMs");
  const jsBaselineRunId = Reflect.get(op, "jsBaselineRunId");
  const rustWasmMs = Reflect.get(op, "rustWasmMs");
  const activeCryptoMs = Reflect.get(op, "activeCryptoMs");
  const speedup = Reflect.get(op, "speedup");
  const activeSpeedup = Reflect.get(op, "activeSpeedup");
  const activeBackend = Reflect.get(op, "activeBackend");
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
  const base = {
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
  if (!isObject(entry)) {
    throw new Error(`Expected object at ${path}`);
  }
  const id = Reflect.get(entry, "id");
  const label = Reflect.get(entry, "label");
  const recordedAt = Reflect.get(entry, "recordedAt");
  const revision = Reflect.get(entry, "revision");
  const runtime = Reflect.get(entry, "runtime");
  const wasm = Reflect.get(entry, "wasm");
  const rawOps = Reflect.get(entry, "operations");
  if (
    typeof id !== "string" ||
    typeof label !== "string" ||
    typeof recordedAt !== "string" ||
    typeof revision !== "string" ||
    !isObject(runtime) ||
    !isObject(wasm) ||
    !Array.isArray(rawOps) ||
    rawOps.length === 0
  ) {
    throw new Error(`Malformed run entry at ${path}`);
  }
  const suites = validateSuites(Reflect.get(entry, "suites"), `${path}.suites`);
  const suiteIds = new Set(suites.map((suite) => suite.id));
  const operations = rawOps.map((op, idx) =>
    validateOperation(op, suiteIds, `${path}.operations[${idx}]`),
  );
  const prRaw = Reflect.get(entry, "pr");
  const pr =
    typeof prRaw === "number" && Number.isInteger(prRaw) && prRaw > 0
      ? prRaw
      : undefined;
  const bun = Reflect.get(runtime, "bun");
  const platform = Reflect.get(runtime, "platform");
  const arch = Reflect.get(runtime, "arch");
  const cpuRaw = Reflect.get(runtime, "cpu");
  const rawBytes = Reflect.get(wasm, "rawBytes");
  const gzipBytes = Reflect.get(wasm, "gzipBytes");
  const initMsRaw = Reflect.get(wasm, "initMs");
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
    initMsRaw !== undefined &&
    (typeof initMsRaw !== "number" ||
      !Number.isFinite(initMsRaw) ||
      initMsRaw < 0)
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
      cpu: typeof cpuRaw === "string" && cpuRaw.length > 0 ? cpuRaw : null,
    },
    wasm: {
      rawBytes,
      gzipBytes,
      ...(initMsRaw === undefined ? {} : { initMs: initMsRaw }),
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
  if (!isObject(parsed)) {
    throw new Error(`Invalid rust-core benchmark ledger at ${sourcePath}`);
  }
  const schemaVersion = Reflect.get(parsed, "schemaVersion");
  if (schemaVersion !== RUST_CORE_BENCHMARK_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported rust-core ledger schemaVersion in ${sourcePath}: ${String(schemaVersion)}`,
    );
  }
  const updatedAt = Reflect.get(parsed, "updatedAt");
  const rawRuns = Reflect.get(parsed, "runs");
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
