/**
 * Detached-worktree sample measurements for `collectCodeHealth.ts`:
 * `agent-tool deslop`, `agent-tool state-machines`, `report:dependencies:json`,
 * and built client WASM/JS/CSS footprints.
 */

import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DayCommitTarget } from "../src/collectLinesLogic";
import {
  mergeSampleSeries,
  planSamples,
  readToolPins,
  sumByteSizes,
  summarizeDependencyReport,
  summarizeDeslopReport,
  summarizeStateMachineReport,
} from "../src/health/codeHealthSampled";
import type {
  AnalysisSample,
  ByteSize,
  FootprintSample,
} from "../src/health/codeHealthTypes";
import {
  checkoutRevision,
  runCommand,
  withScratchWorktree,
} from "./gitHistory";

const MINUTE = 60_000;

/** Historic commands run with their commit's pinned Bun and Rust when installed. */
export interface SampleRuntime {
  readonly env: NodeJS.ProcessEnv;
  readonly bun: string;
  readonly stdoutFile: string;
}

/** One checked-out sample commit and the runtime its commands use. */
export interface SampleCheckout {
  readonly repoRoot: string;
  readonly worktreeDir: string;
  readonly target: DayCommitTarget;
  readonly runtime: SampleRuntime;
  readonly install: () => void;
}

function sampleRuntime(
  worktreeDir: string,
  cargoTarget: string,
  warnedMissingBun: Set<string>,
): SampleRuntime {
  const miseToml = join(worktreeDir, ".mise.toml");
  const pins = readToolPins(
    existsSync(miseToml) ? readFileSync(miseToml, "utf8") : "",
  );
  const installs = join(homedir(), ".local", "share", "mise", "installs");
  const pinnedBun = pins.bun ? join(installs, "bun", pins.bun, "bin") : "";
  const hasPinnedBun = pinnedBun !== "" && existsSync(join(pinnedBun, "bun"));
  if (pins.bun && !hasPinnedBun && !warnedMissingBun.has(pins.bun)) {
    warnedMissingBun.add(pins.bun);
    console.log(
      `  note: pinned bun ${pins.bun} is not installed; falling back to ${process.execPath}`,
    );
  }
  const bunDir = hasPinnedBun ? pinnedBun : dirname(process.execPath);
  const { PATH, HOME, TMPDIR, BUN_INSTALL, LANG } = process.env;
  const rustInstalled =
    pins.rust !== null &&
    existsSync(join(homedir(), ".rustup", "toolchains")) &&
    readdirSync(join(homedir(), ".rustup", "toolchains")).some((name) =>
      name.startsWith(`${pins.rust}-`),
    );
  return {
    bun: join(bunDir, "bun"),
    stdoutFile: join(dirname(worktreeDir), "stdout.txt"),
    env: {
      PATH: `${bunDir}:${PATH ?? ""}`,
      HOME,
      TMPDIR,
      BUN_INSTALL,
      LANG,
      CARGO_TARGET_DIR: cargoTarget,
      ...(rustInstalled && pins.rust ? { RUSTUP_TOOLCHAIN: pins.rust } : {}),
    },
  };
}

/**
 * Runs a historic command with stdout in a file (Bun can drop the tail of a
 * very large `console.log` written to a pipe at exit) and returns it.
 * `tolerateExitCode` keeps output from a command that reports findings with a
 * nonzero exit, such as dependency-cruiser with rule violations.
 */
function runIn(
  runtime: SampleRuntime,
  cwd: string,
  command: string,
  args: readonly string[],
  timeoutMs: number,
  tolerateExitCode = false,
): string {
  const fd = openSync(runtime.stdoutFile, "w");
  try {
    execFileSync(command, [...args], {
      cwd,
      env: runtime.env,
      maxBuffer: 64 * 1_024 * 1_024,
      stdio: ["ignore", fd, "pipe"],
      timeout: timeoutMs,
    });
  } catch (error) {
    const status =
      error instanceof Error && "status" in error ? error.status : null;
    if (!tolerateExitCode || typeof status !== "number") throw error;
  } finally {
    closeSync(fd);
  }
  return readFileSync(runtime.stdoutFile, "utf8");
}

function errorDetail(error: unknown): string {
  if (error instanceof Error && "stderr" in error && error.stderr) {
    const text = Buffer.isBuffer(error.stderr)
      ? error.stderr.toString("utf8")
      : String(error.stderr);
    const last = text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1);
    if (last) return last;
  }
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0] ?? message;
}

/** Runs `measure`, logging and recording `null` when the commit cannot produce it. */
function attempt<T>(
  label: string,
  target: DayCommitTarget,
  measure: () => T,
): T | null {
  try {
    return measure();
  } catch (error) {
    console.log(
      `  ${target.date} ${label}: unavailable (${errorDetail(error)})`,
    );
    return null;
  }
}

/** Installs the checked-out commit's dependencies unless its lockfile is unchanged. */
function createInstaller(repoRoot: string, worktreeDir: string) {
  let installed: string | null = null;
  return (runtime: SampleRuntime): void => {
    const lock = runCommand(
      "git",
      ["-C", worktreeDir, "ls-tree", "HEAD", "--", "bun.lock", "bun.lockb"],
      repoRoot,
    );
    if (lock === installed) return;
    installed = null;
    const args = ["install", "--frozen-lockfile", "--ignore-scripts"];
    runIn(runtime, worktreeDir, runtime.bun, args, 15 * MINUTE);
    installed = lock;
  };
}

function countSubsystems(
  runtime: SampleRuntime,
  worktreeDir: string,
): number | null {
  const module = join(worktreeDir, "scripts", "architecture", "subsystems.ts");
  if (!existsSync(module)) return null;
  const script = `const { subsystems } = await import(${JSON.stringify(module)}); console.log(subsystems.length);`;
  const count = Number(
    runIn(runtime, worktreeDir, runtime.bun, ["-e", script], 2 * MINUTE).trim(),
  );
  return Number.isSafeInteger(count) ? count : null;
}

function hasPackageScript(worktreeDir: string, name: string): boolean {
  const manifest: unknown = JSON.parse(
    readFileSync(join(worktreeDir, "package.json"), "utf8"),
  );
  const scripts =
    typeof manifest === "object" && manifest !== null && "scripts" in manifest
      ? manifest.scripts
      : null;
  return typeof scripts === "object" && scripts !== null && name in scripts;
}

export function measureAnalysis({
  repoRoot,
  worktreeDir,
  target,
  runtime,
  install,
}: SampleCheckout): AnalysisSample {
  const agentTool = join(repoRoot, "node_modules", ".bin", "agent-tool");
  const report = (args: readonly string[]) =>
    JSON.parse(runIn(runtime, worktreeDir, agentTool, args, 20 * MINUTE));
  return {
    date: target.date,
    revision: target.revision,
    deslop: attempt("deslop", target, () =>
      summarizeDeslopReport(
        report([
          "deslop",
          "--limit",
          "0",
          "--include-tests",
          "--by-dir",
          "--json",
        ]),
      ),
    ),
    stateMachines: attempt("state-machines", target, () =>
      summarizeStateMachineReport(
        report(["state-machines", "--limit", "0", "--json"]),
      ),
    ),
    dependencies: attempt("report:dependencies:json", target, () => {
      if (!hasPackageScript(worktreeDir, "report:dependencies:json")) {
        throw new Error("no report:dependencies:json script");
      }
      install();
      const output = runIn(
        runtime,
        worktreeDir,
        runtime.bun,
        ["run", "--silent", "report:dependencies:json"],
        20 * MINUTE,
        true,
      );
      const subsystems = attempt("subsystems", target, () =>
        countSubsystems(runtime, worktreeDir),
      );
      return summarizeDependencyReport(JSON.parse(output), subsystems);
    }),
  };
}

function byteSize(path: string): ByteSize {
  const bytes = readFileSync(path);
  return {
    raw: bytes.byteLength,
    gzip: Bun.gzipSync(bytes, { level: 9 }).byteLength,
  };
}

function sizeOf(path: string): ByteSize | null {
  return existsSync(path) ? byteSize(path) : null;
}

function globSizes(root: string, pattern: string): ByteSize[] {
  if (!existsSync(root)) return [];
  const glob = new Bun.Glob(pattern);
  return [...glob.scanSync({ cwd: root, onlyFiles: true })]
    .sort()
    .map((path) => byteSize(join(root, path)));
}

const STALE_BUILD_DIRS = [
  ["packages", "core", "pkg"],
  ["packages", "app-web", "dist"],
  ["packages", "client-sdk", "dist"],
  ["packages", "sqlite-instance", "dist"],
  ["packages", "app", "dist"],
] as const;

export function measureFootprint(checkout: SampleCheckout): FootprintSample {
  const { worktreeDir, target, runtime } = checkout;
  const coreDir = join(worktreeDir, "packages", "core");
  const webDist = join(worktreeDir, "packages", "app-web", "dist");
  for (const segments of STALE_BUILD_DIRS) {
    rmSync(join(worktreeDir, ...segments), { recursive: true, force: true });
  }
  const installed = attempt("install", target, checkout.install) !== null;
  const buildScript = (name: string) => () => {
    const script = join(coreDir, "scripts", name);
    if (!existsSync(script)) throw new Error(`no ${name}`);
    runIn(runtime, coreDir, "bash", [script], 30 * MINUTE);
  };
  const coreBuilt =
    attempt("core WASM", target, buildScript("buildWasm.sh")) !== null;
  const engineBuilt =
    attempt("engine WASM", target, buildScript("buildEngineWasm.sh")) !== null;
  const webBuilt =
    installed &&
    attempt("app-web build", target, () =>
      runIn(
        runtime,
        worktreeDir,
        runtime.bun,
        ["run", "--cwd", "packages/app-web", "build"],
        30 * MINUTE,
      ),
    ) !== null;
  const sqliteFromDist = webBuilt ? globSizes(webDist, "**/sqlite3.wasm") : [];
  const sqliteFromModules = installed
    ? globSizes(
        join(worktreeDir, "node_modules"),
        "**/@sqlite.org/sqlite-wasm/**/sqlite3.wasm",
      )
    : [];
  return {
    date: target.date,
    revision: target.revision,
    coreWasm: coreBuilt
      ? sizeOf(join(coreDir, "pkg", "tearleads_wasm_bg.wasm"))
      : null,
    engineWasm: engineBuilt
      ? sizeOf(join(coreDir, "pkg", "engine", "tearleads_engine_wasm.wasm"))
      : null,
    sqliteWasm: sqliteFromDist[0] ?? sqliteFromModules[0] ?? null,
    webJs: webBuilt ? sumByteSizes(globSizes(webDist, "**/*.js")) : null,
    webCss: webBuilt ? sumByteSizes(globSizes(webDist, "**/*.css")) : null,
  };
}

export interface SampleSeries<T extends { readonly revision: string }> {
  readonly repoRoot: string;
  readonly label: string;
  readonly wanted: readonly DayCommitTarget[];
  readonly recorded: readonly T[];
  readonly measure: (checkout: SampleCheckout) => T;
  readonly onSample?: ((samples: readonly T[]) => Promise<void>) | undefined;
}

export async function collectSamples<T extends { readonly revision: string }>(
  series: SampleSeries<T>,
): Promise<T[]> {
  const { cached, pending } = planSamples(series.wanted, series.recorded);
  console.log(
    `${series.label}: ${series.wanted.length} samples (${pending.length} to measure).`,
  );
  const measured = new Map<string, T>();
  const merge = (): T[] => mergeSampleSeries(series.wanted, cached, measured);
  if (pending.length > 0) {
    await withScratchWorktree(
      series.repoRoot,
      "tearleads-metrics-health-",
      async (worktreeDir) => {
        const install = createInstaller(series.repoRoot, worktreeDir);
        const cargoTarget = join(dirname(worktreeDir), "cargo-target");
        const warnedMissingBun = new Set<string>();
        for (const [index, target] of pending.entries()) {
          const started = Date.now();
          checkoutRevision(worktreeDir, target.revision);
          const runtime = sampleRuntime(
            worktreeDir,
            cargoTarget,
            warnedMissingBun,
          );
          const sample = series.measure({
            repoRoot: series.repoRoot,
            worktreeDir,
            target,
            runtime,
            install: () => install(runtime),
          });
          measured.set(target.revision, sample);
          if (series.onSample) await series.onSample(merge());
          console.log(
            `  [${index + 1}/${pending.length}] ${target.date} @ ${target.revision.slice(0, 9)} measured in ${Math.round((Date.now() - started) / 1000)} s`,
          );
        }
      },
    );
  }
  return merge();
}
