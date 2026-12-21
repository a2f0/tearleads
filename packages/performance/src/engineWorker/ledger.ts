/**
 * The append-only engine-worker benchmark ledger
 * (`results/engine-worker/benchmarks.json`): one checkpoint per recorded
 * `perf:engine-worker` cross-browser report, optionally with per-crate WASM
 * size attribution from `perf:wasm-size --symbols --json` for both WASM
 * artifacts. The metrics site parses the same file at build time.
 */

export const ENGINE_WORKER_LEDGER_SCHEMA_VERSION = 1 as const;

const WASM_ARTIFACTS = {
  core: "tearleads_wasm_bg.wasm",
  engine: "tearleads_engine_wasm.wasm",
} as const;

export type WasmArtifactKey = keyof typeof WASM_ARTIFACTS;

export interface WasmCrateSize {
  readonly crateGroup: string;
  readonly functionCount: number;
  /** Code-section bytes of the group's function bodies. */
  readonly rawBytes: number;
  /** Gzip size of those bodies compressed on their own. */
  readonly gzipBytes: number;
}

export interface WasmArtifactAttribution {
  readonly artifact: string;
  /** Size of the stripped (shipped-equivalent) build. */
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly codeBytes: number;
  /** The largest crate groups by code bytes, largest first. */
  readonly crates: readonly WasmCrateSize[];
}

export interface EngineWorkerCheckpoint {
  readonly id: string;
  readonly label: string;
  readonly pr?: number;
  /** The unmodified `perf:engine-worker --out-json` report. */
  readonly benchmark: Record<string, unknown>;
  readonly wasmSize?: Readonly<
    Record<WasmArtifactKey, WasmArtifactAttribution>
  >;
}

export interface EngineWorkerLedger {
  readonly schemaVersion: typeof ENGINE_WORKER_LEDGER_SCHEMA_VERSION;
  readonly updatedAt: string;
  readonly checkpoints: readonly EngineWorkerCheckpoint[];
}

const CHECKPOINT_ID = /^\d{3}-[a-z0-9][a-z0-9-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`Expected non-negative number at ${path}`);
  }
  return value;
}

function recordAt(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Expected object at ${path}`);
  }
  return value;
}

function nonEmptyArray(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`Expected non-empty array at ${path}`);
  }
  return value;
}

const BROWSER_METRICS = [
  "coldInit",
  "queries",
  "transactions",
  "memory",
] as const;

function validateBrowser(value: unknown, path: string): void {
  const { browser, browserVersion, engineWorker } = recordAt(value, path);
  if (
    typeof browser !== "string" ||
    typeof browserVersion !== "string" ||
    browser === "" ||
    browserVersion === ""
  ) {
    throw new Error(`Expected browser and browserVersion at ${path}`);
  }
  const metrics = recordAt(engineWorker, `${path}.engineWorker`);
  for (const key of BROWSER_METRICS) {
    recordAt(metrics[key], `${path}.engineWorker.${key}`);
  }
}

/** Checks the fields the metrics site reads from a benchmark report. */
export function validateBenchmarkReport(
  value: unknown,
  path: string,
): Record<string, unknown> {
  const report = recordAt(value, path);
  const {
    schemaVersion,
    recordedAt,
    revision,
    environment,
    config,
    browsers,
    bundleSizes,
  } = report;
  if (schemaVersion !== 1) {
    throw new Error(`Expected a schemaVersion 1 benchmark report at ${path}`);
  }
  if (
    typeof recordedAt !== "string" ||
    typeof revision !== "string" ||
    recordedAt === "" ||
    revision === ""
  ) {
    throw new Error(`Expected recordedAt and revision at ${path}`);
  }
  recordAt(environment, `${path}.environment`);
  const { coldRuns } = recordAt(config, `${path}.config`);
  finiteNumber(coldRuns, `${path}.config.coldRuns`);
  nonEmptyArray(browsers, `${path}.browsers`).forEach((browser, idx) => {
    validateBrowser(browser, `${path}.browsers[${idx}]`);
  });
  const { totals, assets } = recordAt(bundleSizes, `${path}.bundleSizes`);
  nonEmptyArray(assets, `${path}.bundleSizes.assets`).forEach((asset, idx) => {
    const at = `${path}.bundleSizes.assets[${idx}]`;
    const { label, rawBytes, gzipBytes } = recordAt(asset, at);
    if (typeof label !== "string") {
      throw new Error(`Expected an asset label at ${at}`);
    }
    finiteNumber(rawBytes, `${at}.rawBytes`);
    finiteNumber(gzipBytes, `${at}.gzipBytes`);
  });
  const { engineWorkerBundle } = recordAt(totals, `${path}.bundleSizes.totals`);
  const { rawBytes, gzipBytes } = recordAt(
    engineWorkerBundle,
    `${path}.bundleSizes.totals.engineWorkerBundle`,
  );
  finiteNumber(rawBytes, `${path}.bundleSizes.totals.rawBytes`);
  finiteNumber(gzipBytes, `${path}.bundleSizes.totals.gzipBytes`);
  return report;
}

function crateFromReport(value: unknown, path: string): WasmCrateSize {
  const { crateGroup, functionCount, bytes, gzipBytes } = recordAt(value, path);
  if (typeof crateGroup !== "string") {
    throw new Error(`Expected a crate group name at ${path}`);
  }
  if (gzipBytes === undefined) {
    throw new Error(
      `Missing gzipBytes at ${path}: re-run perf:wasm-size from this revision`,
    );
  }
  return {
    crateGroup,
    functionCount: finiteNumber(functionCount, `${path}.functionCount`),
    rawBytes: finiteNumber(bytes, `${path}.bytes`),
    gzipBytes: finiteNumber(gzipBytes, `${path}.gzipBytes`),
  };
}

/**
 * Reads `perf:wasm-size --symbols --json` output into the attribution a
 * checkpoint stores, keeping the `top` largest crates.
 */
export function attributionFromWasmSizeJson(
  value: unknown,
  artifact: WasmArtifactKey,
  top: number,
  path: string,
): WasmArtifactAttribution {
  const outer = recordAt(value, path);
  const { report: nested, stripped } = outer;
  const report = nested === undefined ? outer : recordAt(nested, path);
  const { crateGroups, hasNameSection, codeBytes } = report;
  if (hasNameSection !== true || !isRecord(stripped)) {
    throw new Error(
      `${path} lacks symbols or stripped sizes; use perf:wasm-size --symbols --json output`,
    );
  }
  const { rawBytes, gzipBytes } = stripped;
  return {
    artifact: WASM_ARTIFACTS[artifact],
    rawBytes: finiteNumber(rawBytes, `${path}.rawBytes`),
    gzipBytes: finiteNumber(gzipBytes, `${path}.gzipBytes`),
    codeBytes: finiteNumber(codeBytes, `${path}.codeBytes`),
    crates: nonEmptyArray(crateGroups, `${path}.crateGroups`)
      .slice(0, top)
      .map((crate, idx) =>
        crateFromReport(crate, `${path}.crateGroups[${idx}]`),
      ),
  };
}

function storedAttribution(
  value: unknown,
  path: string,
): WasmArtifactAttribution {
  const { artifact, rawBytes, gzipBytes, codeBytes, crates } = recordAt(
    value,
    path,
  );
  if (typeof artifact !== "string") {
    throw new Error(`Malformed WASM attribution at ${path}`);
  }
  return {
    artifact,
    rawBytes: finiteNumber(rawBytes, `${path}.rawBytes`),
    gzipBytes: finiteNumber(gzipBytes, `${path}.gzipBytes`),
    codeBytes: finiteNumber(codeBytes, `${path}.codeBytes`),
    crates: nonEmptyArray(crates, `${path}.crates`).map((crate, idx) => {
      const at = `${path}.crates[${idx}]`;
      const {
        crateGroup,
        functionCount,
        rawBytes: crateRawBytes,
        gzipBytes: crateGzipBytes,
      } = recordAt(crate, at);
      if (typeof crateGroup !== "string") {
        throw new Error(`Expected a crate group name at ${at}`);
      }
      return {
        crateGroup,
        functionCount: finiteNumber(functionCount, `${at}.functionCount`),
        rawBytes: finiteNumber(crateRawBytes, `${at}.rawBytes`),
        gzipBytes: finiteNumber(crateGzipBytes, `${at}.gzipBytes`),
      };
    }),
  };
}

function storedCheckpoint(
  value: unknown,
  path: string,
): EngineWorkerCheckpoint {
  const { id, label, pr, benchmark, wasmSize } = recordAt(value, path);
  if (typeof id !== "string" || typeof label !== "string") {
    throw new Error(`Malformed checkpoint at ${path}`);
  }
  if (
    pr !== undefined &&
    (typeof pr !== "number" || !Number.isInteger(pr) || pr < 1)
  ) {
    throw new Error(`Expected a positive integer pr at ${path}.pr`);
  }
  const sizes =
    wasmSize === undefined ? undefined : recordAt(wasmSize, `${path}.wasmSize`);
  const { core, engine } = sizes ?? {};
  return {
    id,
    label,
    ...(pr === undefined ? {} : { pr }),
    benchmark: validateBenchmarkReport(benchmark, `${path}.benchmark`),
    ...(sizes === undefined
      ? {}
      : {
          wasmSize: {
            core: storedAttribution(core, `${path}.wasmSize.core`),
            engine: storedAttribution(engine, `${path}.wasmSize.engine`),
          },
        }),
  };
}

export function parseEngineWorkerLedger(
  raw: string,
  path: string,
): EngineWorkerLedger {
  const { schemaVersion, updatedAt, checkpoints } = recordAt(
    JSON.parse(raw),
    path,
  );
  if (schemaVersion !== ENGINE_WORKER_LEDGER_SCHEMA_VERSION) {
    throw new Error(`Unsupported engine-worker ledger schema at ${path}`);
  }
  if (typeof updatedAt !== "string" || !Array.isArray(checkpoints)) {
    throw new Error(`Malformed engine-worker ledger at ${path}`);
  }
  return {
    schemaVersion: ENGINE_WORKER_LEDGER_SCHEMA_VERSION,
    updatedAt,
    checkpoints: checkpoints.map((checkpoint: unknown, idx) =>
      storedCheckpoint(checkpoint, `${path}.checkpoints[${idx}]`),
    ),
  };
}

/** Appends `checkpoint`, refusing a malformed or duplicate id. */
export function appendCheckpoint(
  ledger: EngineWorkerLedger | null,
  checkpoint: EngineWorkerCheckpoint,
  now: string,
): EngineWorkerLedger {
  if (!CHECKPOINT_ID.test(checkpoint.id)) {
    throw new Error(
      `Checkpoint id '${checkpoint.id}' must look like 001-short-slug`,
    );
  }
  const existing = ledger?.checkpoints ?? [];
  if (existing.some((entry) => entry.id === checkpoint.id)) {
    throw new Error(`Checkpoint '${checkpoint.id}' is already recorded`);
  }
  return {
    schemaVersion: ENGINE_WORKER_LEDGER_SCHEMA_VERSION,
    updatedAt: now,
    checkpoints: [...existing, checkpoint],
  };
}
