import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type BuiltArtifactCheckResult,
  DEFAULT_REPO_PACKAGES_DIR,
  findNewestCoreSource,
  formatGuardFailure,
  prebuiltCoreReason,
  statFileMtimeMs,
  TURBO_MTIME_CAVEAT,
} from "./builtArtifactGuards";

interface EngineWasmGuardOptions {
  readonly coreDir?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

const REBUILD_COMMAND = "bun run --cwd packages/core build:engine-wasm";

/**
 * Checks whether an engine file under `packages/core/pkg` exists and is at least as new
 * as what cargo builds it from. `build:native` does not renew it.
 */
export function checkEngineWasmFresh(
  wasmPath: string,
  options: EngineWasmGuardOptions = {},
): BuiltArtifactCheckResult {
  const coreDir = options.coreDir ?? join(DEFAULT_REPO_PACKAGES_DIR, "core");
  const shownPath = relative(coreDir, wasmPath).replaceAll("\\", "/");
  const wasmMtimeMs = statFileMtimeMs(wasmPath);
  if (wasmMtimeMs === null) {
    return {
      message: formatGuardFailure(
        `The WASM engine is missing (${shownPath}).`,
        "This test runs the engine that browsers run.",
        REBUILD_COMMAND,
        TURBO_MTIME_CAVEAT,
        "Build it:",
      ),
      reason: "missing",
      status: "failed",
    };
  }
  const prebuilt = prebuiltCoreReason(options.env ?? process.env);
  if (prebuilt) return { reason: prebuilt, status: "skipped" };
  const newestSource = findNewestCoreSource(coreDir);
  if (newestSource && newestSource.mtimeMs > wasmMtimeMs) {
    return {
      message: formatGuardFailure(
        `The WASM engine is stale (${shownPath} is older than ${newestSource.path}).`,
        "This test runs the engine that browsers run, so an old one can pass or fail for the wrong reason.",
        REBUILD_COMMAND,
        TURBO_MTIME_CAVEAT,
      ),
      reason: "stale",
      status: "failed",
    };
  }
  return { status: "fresh" };
}

/** Reads an engine file for a test. Throws if it is missing or outdated. */
export function readEngineWasm(
  wasm: string | URL,
  options?: EngineWasmGuardOptions,
): Uint8Array<ArrayBuffer> {
  const wasmPath = typeof wasm === "string" ? wasm : fileURLToPath(wasm);
  const result = checkEngineWasmFresh(wasmPath, options);
  if (result.status === "failed") throw new Error(result.message);
  return new Uint8Array(readFileSync(wasmPath));
}
