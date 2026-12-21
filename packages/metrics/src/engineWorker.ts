/**
 * Reads the engine-worker benchmark ledger
 * (`packages/performance/results/engine-worker/benchmarks.json`) at build
 * time: cross-browser `/engine-worker.js` checkpoints from
 * `bun run perf:engine-worker`, each optionally carrying per-crate WASM size
 * attribution for `tearleads_wasm_bg.wasm` and `tearleads_engine_wasm.wasm`.
 */
import { readFile } from "node:fs/promises";
import { field, requireNumber, requireRecord, requireString } from "./rustCore";

export const ENGINE_WORKER_LEDGER_SCHEMA_VERSION = 1 as const;

export interface LatencySummary {
  readonly medianMs: number;
  readonly p95Ms: number;
}

export interface EngineWorkerQueries {
  readonly indexedLookup: LatencySummary;
  readonly listDocuments: LatencySummary;
  readonly searchDocuments: LatencySummary;
  readonly readDocument: LatencySummary;
}

export interface EngineWorkerMemory {
  readonly workerWasmLinearMemoryBytes: number | null;
  readonly workerWasmMemoryCount: number | null;
  readonly pageJsHeapUsedBytes: number | null;
  readonly cdpPageJsHeapUsedBytes: number | null;
  readonly cdpWorkerJsHeapUsedBytes: number | null;
}

export interface EngineWorkerBrowserResult {
  readonly browser: string;
  readonly browserVersion: string;
  readonly coldOpen: LatencySummary;
  readonly coldMigrate: LatencySummary;
  readonly coldTotal: LatencySummary;
  readonly tableCount: number;
  readonly queries: EngineWorkerQueries;
  readonly saveDocumentTx: LatencySummary;
  readonly memory: EngineWorkerMemory;
}

export interface EngineWorkerAsset {
  readonly label: string;
  readonly rawBytes: number;
  readonly gzipBytes: number;
}

export interface WasmCrateSize {
  readonly crateGroup: string;
  readonly functionCount: number;
  readonly rawBytes: number;
  readonly gzipBytes: number;
}

export interface WasmArtifactAttribution {
  readonly artifact: string;
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly codeBytes: number;
  readonly crates: readonly WasmCrateSize[];
}

export interface EngineWorkerCheckpoint {
  readonly id: string;
  readonly label: string;
  readonly pr?: number;
  readonly recordedAt: string;
  readonly revision: string;
  readonly cpu: string | null;
  readonly loadAverage1m?: number;
  readonly coldRuns: number;
  readonly assets: readonly EngineWorkerAsset[];
  /** `engine-worker.js` + `sqlite3.wasm` + `tearleads_engine_wasm.wasm`. */
  readonly stack: { readonly rawBytes: number; readonly gzipBytes: number };
  readonly browsers: readonly EngineWorkerBrowserResult[];
  readonly wasmSize?: {
    readonly core: WasmArtifactAttribution;
    readonly engine: WasmArtifactAttribution;
  };
}

export interface EngineWorkerLedger {
  readonly schemaVersion: typeof ENGINE_WORKER_LEDGER_SCHEMA_VERSION;
  readonly updatedAt: string;
  readonly checkpoints: readonly EngineWorkerCheckpoint[];
}

function requireArray(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`Expected non-empty array at ${path}`);
  }
  return value;
}

function nullableNumber(
  record: Record<string, unknown>,
  key: string,
  path: string,
): number | null {
  return field(record, key) === null ? null : requireNumber(record, key, path);
}

function parseLatency(value: unknown, path: string): LatencySummary {
  const rec = requireRecord(value, path);
  return {
    medianMs: requireNumber(rec, "medianMs", path),
    p95Ms: requireNumber(rec, "p95Ms", path),
  };
}

function parseMemory(value: unknown, path: string): EngineWorkerMemory {
  const rec = requireRecord(value, path);
  return {
    workerWasmLinearMemoryBytes: nullableNumber(
      rec,
      "workerWasmLinearMemoryBytes",
      path,
    ),
    workerWasmMemoryCount: nullableNumber(rec, "workerWasmMemoryCount", path),
    pageJsHeapUsedBytes: nullableNumber(rec, "pageJsHeapUsedBytes", path),
    cdpPageJsHeapUsedBytes: nullableNumber(rec, "cdpPageJsHeapUsedBytes", path),
    cdpWorkerJsHeapUsedBytes: nullableNumber(
      rec,
      "cdpWorkerJsHeapUsedBytes",
      path,
    ),
  };
}

function parseBrowser(value: unknown, path: string): EngineWorkerBrowserResult {
  const rec = requireRecord(value, path);
  const engine = requireRecord(
    field(rec, "engineWorker"),
    `${path}.engineWorker`,
  );
  const cold = requireRecord(field(engine, "coldInit"), `${path}.coldInit`);
  const queries = requireRecord(field(engine, "queries"), `${path}.queries`);
  const txs = requireRecord(
    field(engine, "transactions"),
    `${path}.transactions`,
  );
  const query = (key: string) =>
    parseLatency(field(queries, key), `${path}.queries.${key}`);
  return {
    browser: requireString(rec, "browser", path),
    browserVersion: requireString(rec, "browserVersion", path),
    coldOpen: parseLatency(field(cold, "open"), `${path}.coldInit.open`),
    coldMigrate: parseLatency(
      field(cold, "migrate"),
      `${path}.coldInit.migrate`,
    ),
    coldTotal: parseLatency(field(cold, "total"), `${path}.coldInit.total`),
    tableCount: requireNumber(cold, "tableCount", `${path}.coldInit`),
    queries: {
      indexedLookup: query("indexedLookup"),
      listDocuments: query("listDocuments"),
      searchDocuments: query("searchDocuments"),
      readDocument: query("readDocument"),
    },
    saveDocumentTx: parseLatency(
      field(txs, "saveDocumentTx"),
      `${path}.transactions.saveDocumentTx`,
    ),
    memory: parseMemory(field(engine, "memory"), `${path}.memory`),
  };
}

function parseAttribution(
  value: unknown,
  path: string,
): WasmArtifactAttribution {
  const rec = requireRecord(value, path);
  return {
    artifact: requireString(rec, "artifact", path),
    rawBytes: requireNumber(rec, "rawBytes", path),
    gzipBytes: requireNumber(rec, "gzipBytes", path),
    codeBytes: requireNumber(rec, "codeBytes", path),
    crates: requireArray(field(rec, "crates"), `${path}.crates`).map(
      (item, idx) => {
        const at = `${path}.crates[${idx}]`;
        const crate = requireRecord(item, at);
        return {
          crateGroup: requireString(crate, "crateGroup", at),
          functionCount: requireNumber(crate, "functionCount", at),
          rawBytes: requireNumber(crate, "rawBytes", at),
          gzipBytes: requireNumber(crate, "gzipBytes", at),
        };
      },
    ),
  };
}

function optionalPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

function parseCheckpoint(value: unknown, path: string): EngineWorkerCheckpoint {
  const rec = requireRecord(value, path);
  const bench = requireRecord(field(rec, "benchmark"), `${path}.benchmark`);
  if (field(bench, "schemaVersion") !== 1) {
    throw new Error(`Expected benchmark schemaVersion 1 at ${path}.benchmark`);
  }
  const env = requireRecord(field(bench, "environment"), `${path}.environment`);
  const config = requireRecord(field(bench, "config"), `${path}.config`);
  const sizes = requireRecord(
    field(bench, "bundleSizes"),
    `${path}.bundleSizes`,
  );
  const totals = requireRecord(
    field(sizes, "totals"),
    `${path}.bundleSizes.totals`,
  );
  const stack = requireRecord(
    field(totals, "engineWorkerBundle"),
    `${path}.stack`,
  );
  const cpu = field(env, "cpu");
  const load = field(env, "loadAverage1m");
  const pr = optionalPositiveInt(field(rec, "pr"));
  const wasm =
    field(rec, "wasmSize") === undefined
      ? undefined
      : requireRecord(field(rec, "wasmSize"), `${path}.wasmSize`);
  return {
    id: requireString(rec, "id", path),
    label: requireString(rec, "label", path),
    ...(pr === undefined ? {} : { pr }),
    recordedAt: requireString(bench, "recordedAt", `${path}.benchmark`),
    revision: requireString(bench, "revision", `${path}.benchmark`),
    cpu: typeof cpu === "string" && cpu.length > 0 ? cpu : null,
    ...(typeof load === "number" && Number.isFinite(load)
      ? { loadAverage1m: load }
      : {}),
    coldRuns: requireNumber(config, "coldRuns", `${path}.config`),
    assets: requireArray(field(sizes, "assets"), `${path}.assets`).map(
      (item, idx) => {
        const at = `${path}.assets[${idx}]`;
        const asset = requireRecord(item, at);
        return {
          label: requireString(asset, "label", at),
          rawBytes: requireNumber(asset, "rawBytes", at),
          gzipBytes: requireNumber(asset, "gzipBytes", at),
        };
      },
    ),
    stack: {
      rawBytes: requireNumber(stack, "rawBytes", `${path}.stack`),
      gzipBytes: requireNumber(stack, "gzipBytes", `${path}.stack`),
    },
    browsers: requireArray(field(bench, "browsers"), `${path}.browsers`).map(
      (item, idx) => parseBrowser(item, `${path}.browsers[${idx}]`),
    ),
    ...(wasm === undefined
      ? {}
      : {
          wasmSize: {
            core: parseAttribution(
              field(wasm, "core"),
              `${path}.wasmSize.core`,
            ),
            engine: parseAttribution(
              field(wasm, "engine"),
              `${path}.wasmSize.engine`,
            ),
          },
        }),
  };
}

export function parseEngineWorkerLedger(
  value: unknown,
  path: string,
): EngineWorkerLedger {
  const root = requireRecord(value, path);
  if (field(root, "schemaVersion") !== ENGINE_WORKER_LEDGER_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported engine-worker ledger schemaVersion in ${path}: ${String(field(root, "schemaVersion"))}`,
    );
  }
  const checkpoints = requireArray(
    field(root, "checkpoints"),
    `${path}.checkpoints`,
  ).map((item, idx) => parseCheckpoint(item, `${path}.checkpoints[${idx}]`));
  const ids = new Set(checkpoints.map((checkpoint) => checkpoint.id));
  if (ids.size !== checkpoints.length) {
    throw new Error(`Duplicate checkpoint id in ${path}`);
  }
  return {
    schemaVersion: ENGINE_WORKER_LEDGER_SCHEMA_VERSION,
    updatedAt: requireString(root, "updatedAt", path),
    checkpoints,
  };
}

export async function loadEngineWorkerLedger(
  filePath: string,
): Promise<EngineWorkerLedger> {
  return parseEngineWorkerLedger(
    JSON.parse(await readFile(filePath, "utf8")),
    filePath,
  );
}
