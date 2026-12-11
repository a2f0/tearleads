#!/usr/bin/env bun
/**
 * Incrementally records the API surface: the endpoints `packages/api`
 * registers with Hono on the last first-parent commit of each day, written to
 * `packages/metrics/data/apiSurface.json` as per-day additions and removals.
 *
 * Each pending day is checked out in one temporary detached worktree under
 * os.tmpdir(), installed with its own lockfile (skipped while the lockfile is
 * unchanged), and probed by `probeApiRoutes.ts`, so every era is counted the
 * same way whether or not `generated/openapi.json` existed or covered every route.
 * `bun run metrics:lines` runs this after the line counts; `bun run
 * metrics:api` runs it alone.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  API_SURFACE_SCHEMA_VERSION,
  type ApiSurfaceDay,
  type ApiSurfaceHistory,
  formatApiSurfaceHistory,
  loadApiSurfaceHistory,
  resolveApiSurfaceDays,
} from "../src/apiSurface";
import {
  describeCommandFailure,
  diffEndpoints,
  normalizeHonoRoutes,
  parseCollectApiSurfaceArgs,
  parseProbeOutput,
  planApiSurfaceUpdate,
} from "../src/apiSurfaceLogic";
import type { DayCommitTarget } from "../src/collectLinesLogic";
import {
  checkoutRevision,
  listDailyCommitTargets,
  withScratchWorktree,
} from "./gitHistory";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(scriptDir, "..");
const repoRoot = resolve(packageDir, "..", "..");
const outputPath = join(packageDir, "data", "apiSurface.json");
const probePath = join(scriptDir, "probeApiRoutes.ts");

/** Installs and probes historic code without the caller's deployment settings. */
function isolatedEnvironment(): NodeJS.ProcessEnv {
  const { PATH, HOME, TMPDIR, BUN_INSTALL } = process.env;
  return { PATH, HOME, TMPDIR, BUN_INSTALL };
}

function runIsolated(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
): string {
  try {
    return execFileSync(command, [...args], {
      cwd,
      encoding: "utf8",
      env: isolatedEnvironment(),
      maxBuffer: 25 * 1_024 * 1_024,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
    });
  } catch (error) {
    throw new Error(
      `${command} ${args.join(" ")} failed in ${cwd}:\n${describeCommandFailure(error)}`,
    );
  }
}

/** Measures one checked-out revision; undefined when it has no API package. */
type EndpointMeter = (revision: string) => string[] | undefined;

function createEndpointMeter(worktreeDir: string): EndpointMeter {
  let installedLockfile: string | undefined;
  return (revision) => {
    checkoutRevision(worktreeDir, revision);
    const apiDir = join(worktreeDir, "packages", "api");
    if (!existsSync(join(apiDir, "src"))) return undefined;
    const lockfile = runIsolated(
      "git",
      ["ls-tree", "HEAD", "--", "bun.lock", "bun.lockb"],
      worktreeDir,
      60_000,
    );
    if (lockfile !== installedLockfile) {
      runIsolated(
        "bun",
        ["install", "--frozen-lockfile", "--ignore-scripts"],
        worktreeDir,
        600_000,
      );
      installedLockfile = lockfile;
    }
    const corePkgJson = join(worktreeDir, "packages", "core", "package.json");
    const coreInlineJs = join(
      worktreeDir,
      "packages",
      "core",
      "pkg",
      "inline.js",
    );
    if (existsSync(corePkgJson) && !existsSync(coreInlineJs)) {
      mkdirSync(dirname(coreInlineJs), { recursive: true });
      writeFileSync(
        coreInlineJs,
        'export const defaultCoreTransport = { dispatch() { throw new Error("WASM unavailable during route probing"); }, coreVersion() { return "0.0.0-probe"; } };\n',
        "utf8",
      );
    }
    const stdout = runIsolated("bun", [probePath, apiDir], apiDir, 120_000);
    return normalizeHonoRoutes(parseProbeOutput(stdout));
  };
}

function formatChange(day: ApiSurfaceDay): string {
  return `${day.date} @ ${day.revision.slice(0, 9)}: ${day.endpoints} endpoints (+${day.added.length}, -${day.removed.length})`;
}

function measureDays(
  worktreeDir: string,
  pending: readonly DayCommitTarget[],
  startingEndpoints: readonly string[],
): ApiSurfaceDay[] {
  const measure = createEndpointMeter(worktreeDir);
  let previous = startingEndpoints;
  return pending.map((target) => {
    let current: readonly string[];
    try {
      const measured = measure(target.revision);
      if (measured === undefined && previous.length > 0) {
        throw new Error(
          "packages/api/src is missing after earlier days recorded endpoints; teach scripts/probeApiRoutes.ts where the API moved.",
        );
      }
      current = measured ?? [];
    } catch (error) {
      throw new Error(
        `Could not read the API routes of ${target.date} (${target.revision}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const { added, removed } = diffEndpoints(previous, current);
    previous = current;
    const day = { ...target, endpoints: current.length, added, removed };
    if (added.length + removed.length > 0) console.log(formatChange(day));
    return day;
  });
}

async function readRecordedDays(full: boolean): Promise<ApiSurfaceDay[]> {
  if (full || !existsSync(outputPath)) return [];
  return [...(await loadApiSurfaceHistory(outputPath)).days];
}

export async function collectApiSurface(options: {
  readonly full: boolean;
}): Promise<void> {
  const targets = listDailyCommitTargets(repoRoot);
  const recorded = await readRecordedDays(options.full);
  const { keep, pending } = planApiSurfaceUpdate(targets, recorded);
  console.log(
    `API surface history: ${targets.length} commit days on HEAD (${pending.length} to measure).`,
  );
  if (
    pending.length === 0 &&
    keep.length === recorded.length &&
    existsSync(outputPath) &&
    !options.full
  ) {
    console.log(`API surface history is already up to date (${outputPath}).`);
    return;
  }

  const startingEndpoints =
    resolveApiSurfaceDays(keep).at(-1)?.endpointList ?? [];
  const measured =
    pending.length === 0
      ? []
      : await withScratchWorktree(
          repoRoot,
          "tearleads-metrics-api-",
          (worktreeDir) => measureDays(worktreeDir, pending, startingEndpoints),
        );
  const history: ApiSurfaceHistory = {
    schemaVersion: API_SURFACE_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    days: [...keep, ...measured],
  };
  resolveApiSurfaceDays(history.days);
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, formatApiSurfaceHistory(history), "utf8");
  const latest = history.days.at(-1);
  console.log(
    `Wrote ${history.days.length} days to ${outputPath}${latest ? ` (${latest.endpoints} endpoints on ${latest.date})` : ""}.`,
  );
}

if (import.meta.main) {
  await collectApiSurface(parseCollectApiSurfaceArgs(process.argv.slice(2)));
}
