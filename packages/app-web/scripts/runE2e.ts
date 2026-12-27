/**
 * Runs Playwright E2E tests for app-web. When given `--shard=<current>/<total>`,
 * resolves the duration-balanced spec files from `e2e-timings.json` via
 * `e2eShards.ts` instead of Playwright's test-count sharding so every CI shard
 * carries an even workload and cross-browser specs stay isolated on one shard.
 */
import { resolve } from "node:path";
import {
  assertNoPositionalFilters,
  extractShardArg,
  selectE2eShard,
  specFileRegex,
} from "./e2eShards";

export function exitCodeFromSpawn(result: {
  readonly exitCode: number | null;
  readonly signalCode?: string | number | null | undefined;
}): number {
  if (typeof result.exitCode === "number") return result.exitCode;
  return 1;
}

/** Places shard file regexes before caller flags so variadic flags like `--project` do not consume them. */
export function buildPlaywrightArgs(input: {
  readonly rest: readonly string[];
  readonly shardFiles?: readonly string[];
}): string[] {
  if (!input.shardFiles) return [...input.rest];
  return [...input.shardFiles.map(specFileRegex), ...input.rest];
}

if (import.meta.main) {
  const packageRoot = resolve(import.meta.dir, "..");
  const { shard, rest } = extractShardArg(process.argv.slice(2));
  const {
    NO_COLOR: _noColor,
    FORCE_COLOR: _forceColor,
    ...cleanEnv
  } = process.env;
  const env: Record<string, string | undefined> =
    shard === undefined
      ? { ...cleanEnv }
      : { ...cleanEnv, TEARLEADS_E2E_SHARD: shard };

  let shardFiles: readonly string[] | undefined;
  if (shard !== undefined) {
    assertNoPositionalFilters(rest);
    shardFiles = selectE2eShard(packageRoot, shard).files;
  }

  const child = Bun.spawnSync(
    [
      resolve(packageRoot, "node_modules/.bin/playwright"),
      "test",
      ...buildPlaywrightArgs({
        rest,
        ...(shardFiles ? { shardFiles } : {}),
      }),
    ],
    {
      cwd: packageRoot,
      env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  process.exitCode = exitCodeFromSpawn(child);
}
