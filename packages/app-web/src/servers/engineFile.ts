import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Which of the two engine files of `packages/core/scripts/buildEngineWasm.sh`.
 *
 * - `app`: what people download, and what the SDK and nearly all tests use.
 * - `dev`: can also fill a local database with made-up content, for the demo and
 *   the development server.
 */
export type EngineKind = "app" | "dev";

/** The engine of a production build or a test server of this app variant. */
export function engineKindOf(appVariant: string | undefined): EngineKind {
  return appVariant === "demo" ? "dev" : "app";
}

const DEV_ENGINE_WASM = fileURLToPath(
  new URL(
    "../../../core/pkg/engine-dev/tearleads_engine_wasm.wasm",
    import.meta.url,
  ),
);

/** `path`, or an error that names the command that builds it. */
export function requireDevEngine(path = DEV_ENGINE_WASM): string {
  if (!existsSync(path)) {
    throw new Error(
      `Missing ${path}, the engine for development and the demo. Run \`bun run --cwd packages/core build:engine-wasm\` first.`,
    );
  }
  return path;
}

/** Where a file of the engine worker is. Both engines share all but their own. */
export function engineFilePath(engine: EngineKind, name: string): string {
  return engine === "dev" && name === "tearleads_engine_wasm.wasm"
    ? requireDevEngine()
    : fileURLToPath(
        import.meta.resolve(`@tearleads/client-sdk/sqlite/${name}`),
      );
}
