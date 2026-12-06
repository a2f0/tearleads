import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { CoreWasmTransport } from "./transport";

interface WasmPackWebModule {
  readonly initSync: (options: {
    module: WebAssembly.Module | BufferSource;
  }) => unknown;
  readonly dispatch: (requestBytes: Uint8Array) => Uint8Array;
  readonly core_version: () => string;
}

function isWasmPackWebModule(value: unknown): value is WasmPackWebModule {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return (
    "initSync" in value &&
    typeof value.initSync === "function" &&
    "dispatch" in value &&
    typeof value.dispatch === "function" &&
    "core_version" in value &&
    typeof value.core_version === "function"
  );
}

/**
 * Loads the locally built `packages/tearleads-core/pkg/tearleads_wasm` bundle
 * synchronously via `initSync` for Bun/Node hosts and tests.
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

  if (!isWasmPackWebModule(glue)) {
    throw new Error(
      `Invalid wasm-pack module at ${jsEntry}: expected initSync, dispatch, and core_version exports`,
    );
  }

  const module = new WebAssembly.Module(wasmBytes);
  glue.initSync({ module });

  return {
    dispatch: (requestBytes) => glue.dispatch(requestBytes),
    coreVersion: () => glue.core_version(),
  };
}
