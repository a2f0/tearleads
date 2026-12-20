import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The worker, and the modules it loads from its own directory. */
const ENGINE_FILES = [
  "engine-worker.js",
  "sqlite3.wasm",
  "tearleads_engine_wasm.wasm",
] as const;

export interface PreparedEngineAsset {
  readonly emitAndAssertBuildOutput: (
    outputPaths: readonly string[],
  ) => Promise<void>;
  readonly workerUrl: string;
}

/**
 * Serves the engine worker and its WebAssembly from a directory named by their
 * content. A page then starts the engine it was built with, whatever an older
 * service worker or a newer deploy serves, and the worker finds its own modules
 * beside itself.
 */
export async function prepareEngineAsset(params: {
  readonly distDir: string;
  readonly sourceDir?: string;
}): Promise<PreparedEngineAsset> {
  const files = await Promise.all(
    ENGINE_FILES.map(async (name) => ({
      bytes: await readFile(
        params.sourceDir !== undefined
          ? join(params.sourceDir, name)
          : fileURLToPath(
              import.meta.resolve(`@tearleads/client-sdk/sqlite/${name}`),
            ),
      ),
      name,
    })),
  );
  const hashes = files.map(({ bytes, name }) => `${name}:${Bun.hash(bytes)}`);
  const directory = `engine/${Bun.hash(hashes.join("\n")).toString(36)}`;
  const workerUrl = `/${directory}/engine-worker.js`;

  return {
    async emitAndAssertBuildOutput(outputPaths) {
      const scripts = await Promise.all(
        outputPaths
          .filter((path) => path.endsWith(".js"))
          .map((path) => readFile(path, "utf8")),
      );
      if (!scripts.some((source) => source.includes(workerUrl))) {
        throw new Error(`No script starts the engine from ${workerUrl}.`);
      }
      for (const { bytes, name } of files) {
        await Bun.write(join(params.distDir, directory, name), bytes);
      }
    },
    workerUrl,
  };
}
