/**
 * Appends one checkpoint to the engine-worker benchmark ledger. See
 * `packages/performance/results/engine-worker/README.md`.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  appendCheckpoint,
  attributionFromWasmSizeJson,
  type EngineWorkerLedger,
  parseEngineWorkerLedger,
  validateBenchmarkReport,
} from "./ledger";
import { parseRecordArgs, RECORD_USAGE, type RecordOptions } from "./options";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

async function readLedger(path: string): Promise<EngineWorkerLedger | null> {
  try {
    return parseEngineWorkerLedger(await readFile(path, "utf8"), path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function record(options: RecordOptions): Promise<void> {
  const benchmark = validateBenchmarkReport(
    await readJson(options.benchPath),
    options.benchPath,
  );
  const wasmSize =
    options.coreWasmPath === undefined || options.engineWasmPath === undefined
      ? undefined
      : {
          core: attributionFromWasmSizeJson(
            await readJson(options.coreWasmPath),
            "core",
            options.top,
            options.coreWasmPath,
          ),
          engine: attributionFromWasmSizeJson(
            await readJson(options.engineWasmPath),
            "engine",
            options.top,
            options.engineWasmPath,
          ),
        };
  const ledger = appendCheckpoint(
    await readLedger(options.ledgerPath),
    {
      id: options.id,
      label: options.label,
      ...(options.pr === undefined ? {} : { pr: options.pr }),
      benchmark,
      ...(wasmSize === undefined ? {} : { wasmSize }),
    },
    new Date().toISOString(),
  );
  await mkdir(dirname(options.ledgerPath), { recursive: true });
  await writeFile(options.ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
  console.log(
    `Recorded ${options.id} (${ledger.checkpoints.length} checkpoints) in ${options.ledgerPath}`,
  );
}

const { INIT_CWD: initCwd } = process.env;
const options = parseRecordArgs(
  process.argv.slice(2),
  initCwd && initCwd.length > 0 ? initCwd : REPO_ROOT,
  resolve(
    REPO_ROOT,
    "packages/performance/results/engine-worker/benchmarks.json",
  ),
);
if (options.help) {
  console.log(RECORD_USAGE);
} else {
  await record(options);
}
