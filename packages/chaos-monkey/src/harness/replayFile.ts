import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { type ChaosOperation, parseOperations } from "./chaosOperations";
import type { ChaosRunError } from "./chaosRun";

const PACKAGE = join(import.meta.dir, "..", "..");
/** Runs that failed once and that every later version must pass. */
const REPLAYS = join(PACKAGE, "replays");
/** Where a failing run leaves its record. Git ignores it. */
const FAILURES = join(PACKAGE, "failures");

export interface Replay {
  /** What the run once showed, or how it failed. */
  readonly failure: string;
  readonly operations: readonly ChaosOperation[];
}

export function parseReplay(text: string): Replay {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null) {
    throw new Error("A replay is an object");
  }
  const failure: unknown = Reflect.get(value, "failure");
  if (typeof failure !== "string" || failure.trim() === "") {
    throw new Error("A replay says how its run failed");
  }
  return {
    failure,
    operations: parseOperations(Reflect.get(value, "operations")),
  };
}

export async function readReplay(path: string): Promise<Replay> {
  return parseReplay(await Bun.file(path).text());
}

/** The path of every committed replay, in a fixed order. */
export async function listReplays(): Promise<readonly string[]> {
  const names = await readdir(REPLAYS);
  return names
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => join(REPLAYS, name));
}

/** Saves `replay` for `bun run shrink` or for the corpus; returns its path. */
export async function saveFailure(
  name: string,
  replay: Replay,
): Promise<string> {
  await mkdir(FAILURES, { recursive: true });
  const path = join(FAILURES, `${name}.json`);
  await Bun.write(path, `${JSON.stringify(replay, null, 2)}\n`);
  return path;
}

/** Saves what `error` recorded, and says where and how to run it again. */
export async function explainFailure(
  name: string,
  error: ChaosRunError,
): Promise<Error> {
  const path = await saveFailure(name, error.record);
  return new Error(
    [
      `Chaos run ${name} failed: ${error.message}`,
      `Recorded in ${path}`,
      `Replay it: CHAOS_REPLAY=${path} bun run --cwd packages/chaos-monkey replay`,
      `Shrink it: CHAOS_REPLAY=${path} bun run --cwd packages/chaos-monkey shrink`,
    ].join("\n"),
    { cause: error },
  );
}
