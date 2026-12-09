import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getDefaultDatabaseWorkerEntrypointUrl,
  getSqliteLicensesUrl,
  getSqliteWasmAssetUrl,
} from "@tearleads/sqlite-worker/assets";
import { moduleSpecifiers } from "./packageOutput";

const sqliteInstanceDir = fileURLToPath(
  new URL("../../sqlite-instance/", import.meta.url),
);
const coreDir = fileURLToPath(new URL("../../core/", import.meta.url));
const engineWasmSourcePath = join(
  coreDir,
  "pkg",
  "engine",
  "tearleads_engine_wasm.wasm",
);

function ensureEngineWasmAsset(): void {
  if (!existsSync(engineWasmSourcePath)) {
    throw new Error(
      `Missing ${engineWasmSourcePath}. Run \`bun run --cwd packages/core build:engine-wasm\` (or build via Turbo \`^build\`) first.`,
    );
  }
}

// The worker bundles SQLite's module and copies its WebAssembly, which
// @tearleads/sqlite-instance downloads when it builds and skips once present,
// so every caller works from a clean checkout.
function buildSqliteInstance() {
  const result = spawnSync(
    process.execPath,
    ["run", "--cwd", sqliteInstanceDir, "build"],
    { stdio: "inherit" },
  );
  if (result.status !== 0) {
    throw new Error(
      `building @tearleads/sqlite-instance exited with ${result.status}`,
    );
  }
}

const engineWorkerEntrypointPath = fileURLToPath(
  new URL(
    "../src/sqlite/engine-worker/engineWorkerEntrypoint.ts",
    import.meta.url,
  ),
);

async function buildBundledWorker(
  entrypoint: string,
  label: string,
): Promise<string> {
  const build = await Bun.build({
    entrypoints: [entrypoint],
    format: "esm",
    minify: true,
    target: "browser",
  });
  const [worker] = build.outputs;
  if (!build.success || !worker) {
    throw new AggregateError(build.logs, `Failed to build ${label}`);
  }
  // Bun leaves an import it cannot resolve in the bundle instead of failing,
  // and a host serves the worker on its own, so any import left would only
  // fail in the browser.
  const source = await worker.text();
  const unresolved = moduleSpecifiers(source);
  if (unresolved.length > 0) {
    throw new Error(`${label} still imports ${unresolved.join(", ")}`);
  }
  return source;
}

// Writes the files a host serves for createSQLiteRuntime and the co-located
// Rust engine worker: each worker as one self-contained module, the SQLite and
// Rust engine WebAssembly modules they load beside themselves (resolved against
// each module's own URL), and the SQLite licenses.
export async function buildSqliteWorker(outDir: string): Promise<void> {
  buildSqliteInstance();
  const [workerSource, engineWorkerSource] = await Promise.all([
    buildBundledWorker(
      fileURLToPath(getDefaultDatabaseWorkerEntrypointUrl()),
      "the SQLite worker",
    ),
    buildBundledWorker(
      engineWorkerEntrypointPath,
      "the co-located Rust engine worker",
    ),
  ]);
  await mkdir(outDir, { recursive: true });
  await Bun.write(join(outDir, "worker.js"), workerSource);
  await Bun.write(join(outDir, "engine-worker.js"), engineWorkerSource);
  await copyFile(
    fileURLToPath(getSqliteWasmAssetUrl()),
    join(outDir, "sqlite3.wasm"),
  );
  await copyFile(
    fileURLToPath(getSqliteLicensesUrl()),
    join(outDir, "sqlite3-licenses.md"),
  );
  ensureEngineWasmAsset();
  await copyFile(
    engineWasmSourcePath,
    join(outDir, "tearleads_engine_wasm.wasm"),
  );
}

if (import.meta.main) {
  const outDir = process.argv[2];
  if (!outDir) {
    throw new Error("usage: bun scripts/buildSqliteWorker.ts <out-dir>");
  }
  await buildSqliteWorker(outDir);
}
