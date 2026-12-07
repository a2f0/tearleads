import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { cpus } from "node:os";
import { resolve } from "node:path";
import { loadLocalWasmTransport } from "@tearleads/core/bun";
import { repositoryRoot } from "../reportFiles";
import type { JsBaseline } from "./ledger";
import type {
  RustCoreOperationBenchmark,
  RustCoreRunEntry,
  RustCoreWasmSize,
} from "./schema";
import { measureMedianOpMs, speedupOver, summarizeRunTotals } from "./stats";
import type { BenchmarkSuite, OperationSpec } from "./suite";

export interface RunRustCoreBenchmarksOptions {
  readonly id: string;
  readonly label: string;
  readonly samples: number;
  readonly pr?: number;
  readonly suites: readonly BenchmarkSuite[];
  /** JavaScript baselines carried from earlier runs, by operation id. */
  readonly jsBaselines: ReadonlyMap<string, JsBaseline>;
}

interface PreparedSuite {
  readonly suite: BenchmarkSuite;
  readonly specs: readonly OperationSpec[];
}

function currentRevision(): string {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  }).trim();
}

async function readWasmSize(): Promise<RustCoreWasmSize> {
  const wasmPath = resolve(
    repositoryRoot,
    "packages/core/pkg/tearleads_wasm_bg.wasm",
  );
  let raw: Buffer;
  try {
    raw = await readFile(wasmPath);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      throw new Error(
        `Missing built WASM artifact at ${wasmPath}. Run: bun run --filter @tearleads/core build`,
      );
    }
    throw error;
  }
  const gzipped = Bun.gzipSync(new Uint8Array(raw));
  return {
    rawBytes: raw.byteLength,
    gzipBytes: gzipped.byteLength,
  };
}

function assertMigratedSpecIsRecordable(
  spec: OperationSpec,
  jsBaselines: ReadonlyMap<string, JsBaseline>,
): void {
  if (spec.activeBackend !== "rust-wasm") return;
  if (!spec.runRust) {
    throw new Error(
      `Operation '${spec.id}' is active on rust-wasm but declares no runRust arm`,
    );
  }
  if (!jsBaselines.has(spec.id)) {
    throw new Error(
      `Operation '${spec.id}' is active on rust-wasm but no recorded run measured it on JavaScript; record its JS baseline before migrating it`,
    );
  }
}

/**
 * Refuses a spec the ledger could not record truthfully, before anything is
 * measured: a duplicate suite or operation id, a migrated operation with no
 * Rust arm, or a migrated operation whose JavaScript latency was never recorded.
 */
export function assertRecordableSpecs(
  prepared: readonly PreparedSuite[],
  jsBaselines: ReadonlyMap<string, JsBaseline>,
): void {
  const seen = new Set<string>();
  const seenSuites = new Set<string>();
  for (const { suite, specs } of prepared) {
    if (seenSuites.has(suite.id)) {
      throw new Error(`Duplicate benchmark suite id '${suite.id}'`);
    }
    seenSuites.add(suite.id);
    if (specs.length === 0) {
      throw new Error(`Suite '${suite.id}' has no operations`);
    }
    for (const spec of specs) {
      if (seen.has(spec.id)) {
        throw new Error(`Duplicate benchmark operation id '${spec.id}'`);
      }
      seen.add(spec.id);
      assertMigratedSpecIsRecordable(spec, jsBaselines);
    }
  }
}

async function measureSpec(
  suite: BenchmarkSuite,
  spec: OperationSpec,
  options: RunRustCoreBenchmarksOptions,
): Promise<RustCoreOperationBenchmark> {
  const activeCryptoMs = await measureMedianOpMs(
    spec.runActive,
    spec.iterationsPerSample,
    options.samples,
  );
  const rustWasmMs = spec.runRust
    ? await measureMedianOpMs(
        spec.runRust,
        spec.iterationsPerSample,
        options.samples,
      )
    : null;
  // `assertRecordableSpecs` has ruled out a migrated operation with no
  // carried baseline, so only a JavaScript-active one measures its own.
  const baseline = options.jsBaselines.get(spec.id) ?? {
    ms: activeCryptoMs,
    runId: options.id,
  };
  return {
    id: spec.id,
    suite: suite.id,
    slice: spec.group,
    label: spec.label,
    unit: "ms",
    iterationsPerSample: spec.iterationsPerSample,
    samples: options.samples,
    jsBaselineMs: baseline.ms,
    jsBaselineRunId: baseline.runId,
    rustWasmMs,
    activeCryptoMs,
    speedup: rustWasmMs === null ? null : speedupOver(baseline.ms, rustWasmMs),
    activeSpeedup: speedupOver(baseline.ms, activeCryptoMs),
    activeBackend: spec.activeBackend,
  };
}

export async function runRustCoreBenchmarks(
  options: RunRustCoreBenchmarksOptions,
): Promise<RustCoreRunEntry> {
  const transport = await loadLocalWasmTransport();
  const wasm = await readWasmSize();
  const prepared: PreparedSuite[] = [];
  for (const suite of options.suites) {
    prepared.push({ suite, specs: await suite.prepare({ transport }) });
  }
  assertRecordableSpecs(prepared, options.jsBaselines);

  const operations: RustCoreOperationBenchmark[] = [];
  for (const { suite, specs } of prepared) {
    for (const spec of specs) {
      operations.push(await measureSpec(suite, spec, options));
    }
  }

  return {
    id: options.id,
    label: options.label,
    recordedAt: new Date().toISOString(),
    revision: currentRevision(),
    ...(options.pr === undefined ? {} : { pr: options.pr }),
    runtime: {
      bun: Bun.version,
      platform: process.platform,
      arch: process.arch,
      cpu: cpus()[0]?.model ?? null,
    },
    wasm,
    ...summarizeRunTotals(operations),
    suites: options.suites.map((suite) => ({
      id: suite.id,
      label: suite.label,
    })),
    operations,
  };
}
