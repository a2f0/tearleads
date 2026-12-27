/**
 * Runs Playwright E2E tests for app-web. When given `--shard=<current>/<total>`,
 * resolves the duration-balanced spec files from `e2e-timings.json` via
 * `e2eShards.ts` instead of Playwright's test-count sharding so every CI shard
 * carries an even workload and cross-browser specs stay isolated on one shard.
 */
import { resolve } from "node:path";
import { extractShardArg, selectE2eShard, specFileRegex } from "./e2eShards";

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
  const playwrightArgs = [...rest];

  if (shard !== undefined) {
    const selected = selectE2eShard(packageRoot, shard);
    playwrightArgs.push(...selected.files.map(specFileRegex));
  }

  const child = Bun.spawnSync(
    [
      resolve(packageRoot, "node_modules/.bin/playwright"),
      "test",
      ...playwrightArgs,
    ],
    {
      cwd: packageRoot,
      env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  process.exitCode = child.exitCode;
}
