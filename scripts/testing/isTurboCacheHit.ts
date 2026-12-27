import { resolve } from "node:path";

interface DryRunTask {
  readonly command?: unknown;
  readonly cache?: { readonly status?: unknown };
}

/** True when a `turbo run --dry=json` payload has executable tasks and all hit cache. */
export function isTurboDryRunAllHit(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const { tasks } = value as { readonly tasks?: unknown };
  if (!Array.isArray(tasks)) return false;
  const executable = tasks.filter((task): task is DryRunTask => {
    if (task === null || typeof task !== "object" || Array.isArray(task))
      return false;
    const { command } = task as DryRunTask;
    return (
      typeof command === "string" &&
      command.length > 0 &&
      command !== "<NONEXISTENT>"
    );
  });
  return (
    executable.length > 0 &&
    executable.every((task) => task.cache?.status === "HIT")
  );
}

export function runTurboCacheProbe(input: {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly turbo?: string;
}): boolean {
  const { TURBO_FORCE: force } = input.env;
  const separator = input.args.indexOf("--");
  const turboArgs = separator < 0 ? input.args : input.args.slice(0, separator);
  const passThrough = separator < 0 ? [] : input.args.slice(separator);
  if (force === "true" || force === "1" || turboArgs.length === 0) return false;
  const turbo = input.turbo ?? resolve(input.cwd, "node_modules/.bin/turbo");
  const result = Bun.spawnSync(
    [turbo, "run", ...turboArgs, "--dry=json", ...passThrough],
    { cwd: input.cwd, env: input.env, stdout: "pipe", stderr: "inherit" },
  );
  if (result.exitCode !== 0) return false;
  try {
    return isTurboDryRunAllHit(JSON.parse(result.stdout.toString()));
  } catch {
    return false;
  }
}

if (import.meta.main) {
  const hit = runTurboCacheProbe({
    args: process.argv.slice(2),
    cwd: resolve(import.meta.dir, "../.."),
    env: process.env,
  });
  process.stdout.write(hit ? "true" : "false");
}
