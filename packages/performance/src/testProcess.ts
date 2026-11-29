import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

export interface TestProcessResult {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly wallMs: number;
}

/** The signals that stop this process, with the number each exits with. */
const stopSignals: ReadonlyMap<NodeJS.Signals, number> = new Map([
  ["SIGHUP", 1],
  ["SIGINT", 2],
  ["SIGTERM", 15],
]);

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group is already gone.
  }
}

interface BunProcessInput {
  readonly cwd: string;
  readonly command: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly log: string;
  readonly timeoutMs: number;
}

async function runProcess(
  input: BunProcessInput,
  ownGroup: boolean,
): Promise<TestProcessResult> {
  const descriptor = openSync(input.log, "w", 0o600);
  const started = performance.now();
  let timedOut = false;
  let exitCode: number | null;
  try {
    const child = spawn(process.execPath, [...input.command], {
      cwd: input.cwd,
      env: { ...input.env },
      stdio: ["ignore", descriptor, descriptor],
      detached: ownGroup,
    });
    const kill = () => {
      if (ownGroup) killGroup(child.pid);
      else child.kill("SIGKILL");
    };
    const stop = (signal: NodeJS.Signals) => {
      kill();
      process.exit(128 + (stopSignals.get(signal) ?? 15));
    };
    if (ownGroup)
      for (const signal of stopSignals.keys()) process.once(signal, stop);
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, input.timeoutMs);
    try {
      exitCode = await new Promise<number | null>((settle, fail) => {
        child.once("error", fail);
        child.once("exit", (code) => settle(code));
      });
    } finally {
      clearTimeout(timer);
      for (const signal of stopSignals.keys()) process.off(signal, stop);
      // A group leader that exited may still have left members running.
      if (ownGroup) killGroup(child.pid);
    }
  } finally {
    closeSync(descriptor);
  }
  return {
    exitCode,
    timedOut,
    wallMs: Math.round(performance.now() - started),
  };
}

/**
 * Runs Bun with `command` in `cwd`, writing its output to `log`,
 * owner-only, and killing it after `timeoutMs`. The command stays in this
 * process's group, so whatever stops the group stops it too.
 */
export function runBunProcess(
  input: BunProcessInput,
): Promise<TestProcessResult> {
  return runProcess(input, false);
}

/**
 * As {@link runBunProcess}, with the command leading a process group of its
 * own that is killed whole when the command ends or times out: the test
 * processes a suite started through `runBunProcess`, and the API a test
 * booted, all of which stay in the group. Left running, they would overlap
 * the next run and skew it. The terminal no longer delivers an interrupt or
 * hangup to that group, so one that reaches this process, or a termination,
 * kills the group and exits. Use it for the outermost run only: a group
 * started inside another would escape the outer group's kill.
 */
export function runBunProcessGroup(
  input: BunProcessInput,
): Promise<TestProcessResult> {
  return runProcess(input, true);
}

/** Runs `bun test` with `args`, as {@link runBunProcess} runs a command. */
export function runTestProcess(input: {
  readonly cwd: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly log: string;
  readonly timeoutMs: number;
}): Promise<TestProcessResult> {
  return runBunProcess({
    cwd: input.cwd,
    command: ["test", ...input.args],
    env: input.env,
    log: input.log,
    timeoutMs: input.timeoutMs,
  });
}

/** A test file argument Bun reads as a path rather than a name filter. */
export function testFileArgument(file: string): string {
  return file.startsWith("./") || file.startsWith("/") ? file : `./${file}`;
}

/**
 * The preloads a package's `bunfig.toml` names for `bun test`. Passing any
 * `--preload` on the command line replaces them, so a caller adding one
 * names these first. Only a missing file means none: any other read error
 * is thrown, since dropping the package's preloads would skew what runs.
 */
export async function packagePreloads(packageRoot: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(resolve(packageRoot, "bunfig.toml"), "utf8");
  } catch (error) {
    if (Reflect.get(Object(error), "code") === "ENOENT") return [];
    throw error;
  }
  const config: unknown = Bun.TOML.parse(text);
  const test: unknown =
    typeof config === "object" && config !== null
      ? Reflect.get(config, "test")
      : undefined;
  const preload: unknown =
    typeof test === "object" && test !== null
      ? Reflect.get(test, "preload")
      : undefined;
  if (preload === undefined) return [];
  const list = typeof preload === "string" ? [preload] : preload;
  if (!Array.isArray(list) || !list.every((item) => typeof item === "string"))
    throw new Error(`${packageRoot}/bunfig.toml has an unreadable preload.`);
  return list;
}

/** The last lines of a log, for the terminal. */
export async function logTail(log: string, lines = 15): Promise<string> {
  const text = await readFile(log, "utf8");
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}
