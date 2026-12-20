import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type EngineKind, engineFilePath } from "../src/servers/engineFile";

const ENGINE_WASM = "tearleads_engine_wasm.wasm";

/** The worker, and the modules it loads from its own directory. */
const ENGINE_FILES = ["engine-worker.js", "sqlite3.wasm", ENGINE_WASM] as const;

/** Only an engine with the seeding commands has this text. */
export const SEEDING_TEXT =
  "local seeding commands are disabled on this engine instance";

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
 *
 * Refuses a file that is not the one of `engine`: nobody would notice that the app
 * carries the seeding commands, only that it is larger.
 */
export async function prepareEngineAsset(params: {
  readonly distDir: string;
  readonly engine: EngineKind;
  readonly sourceDir?: string;
}): Promise<PreparedEngineAsset> {
  const files = await Promise.all(
    ENGINE_FILES.map(async (name) => ({
      bytes: await readFile(
        params.sourceDir !== undefined
          ? join(params.sourceDir, name)
          : engineFilePath(params.engine, name),
      ),
      name,
    })),
  );
  const seeds = files.some(
    ({ bytes, name }) => name === ENGINE_WASM && bytes.includes(SEEDING_TEXT),
  );
  if (seeds !== (params.engine === "dev")) {
    throw new Error(
      `The engine file ${seeds ? "has" : "lacks"} the seeding commands, so it is not the "${params.engine}" one. Run \`bun run --cwd packages/core build:engine-wasm\` and build the SDK again.`,
    );
  }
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
