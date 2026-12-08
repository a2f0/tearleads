import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { CoreWasmTransport } from "./transport";

interface CoreWasmModule {
  readonly createWasmTransport: (
    getModule: () => WebAssembly.Module | BufferSource,
  ) => CoreWasmTransport;
  readonly initSync: (options: {
    module: WebAssembly.Module | BufferSource;
  }) => unknown;
}

function isCoreWasmModule(value: unknown): value is CoreWasmModule {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return (
    "createWasmTransport" in value &&
    typeof value.createWasmTransport === "function" &&
    "initSync" in value &&
    typeof value.initSync === "function"
  );
}

/**
 * Loads the locally built `packages/core/pkg/tearleads_wasm` bundle
 * synchronously via `initSync` for Bun hosts and tests, returning a
 * trap-recoverable transport backed by `syncGlue.js`.
 */
export async function loadLocalWasmTransport(
  pkgDir?: string,
): Promise<CoreWasmTransport> {
  const dir = pkgDir ?? resolve(import.meta.dir, "../pkg");
  const jsEntry = resolve(dir, "tearleads_wasm.js");
  const wasmPath = resolve(dir, "tearleads_wasm_bg.wasm");

  const [wasmBytes, glue] = await Promise.all([
    readFile(wasmPath),
    import(jsEntry),
  ]);

  if (!isCoreWasmModule(glue)) {
    throw new Error(
      `Invalid @tearleads/core WASM module at ${jsEntry}: expected createWasmTransport and initSync exports`,
    );
  }

  const module = new WebAssembly.Module(wasmBytes);
  glue.initSync({ module });
  return glue.createWasmTransport(() => module);
}
