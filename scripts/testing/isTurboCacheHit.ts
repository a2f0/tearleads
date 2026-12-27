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

if (import.meta.main) {
  const { TURBO_FORCE: force } = process.env;
  const args = process.argv.slice(2);
  const separator = args.indexOf("--");
  const turboArgs = separator < 0 ? args : args.slice(0, separator);
  const passThrough = separator < 0 ? [] : args.slice(separator);
  if (force === "true" || force === "1" || turboArgs.length === 0) {
    process.stdout.write("false");
  } else {
    const root = resolve(import.meta.dir, "../..");
    const turbo = resolve(root, "node_modules/.bin/turbo");
    const result = Bun.spawnSync(
      [turbo, "run", ...turboArgs, "--dry=json", ...passThrough],
      { cwd: root, env: process.env, stdout: "pipe", stderr: "inherit" },
    );
    let hit = false;
    if (result.exitCode === 0) {
      try {
        hit = isTurboDryRunAllHit(JSON.parse(result.stdout.toString()));
      } catch {
        hit = false;
      }
    }
    process.stdout.write(hit ? "true" : "false");
  }
}
