import { resolve } from "node:path";
import { repositoryRoot } from "../reportFiles";

export const DEFAULT_LEDGER_PATH = resolve(
  repositoryRoot,
  "packages/performance/results/rust-core/benchmarks.json",
);

const UNRECORDED_RUN_ID = "unrecorded";

export interface CliOptions {
  readonly record: boolean;
  readonly id: string;
  readonly label: string;
  readonly samples: number;
  readonly pr?: number;
  readonly outputPath: string;
  /** Suite ids to run; every registered suite when empty. */
  readonly suiteIds: readonly string[];
}

function requireFlagValue(
  argv: readonly string[],
  index: number,
  flag: string,
): string {
  const value = argv[index + 1];
  if (!value) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parsePositiveInt(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return parsed;
}

/**
 * Each operation's backend is declared in its suite file, so there is no
 * backend flag. A recorded run names itself and measures every suite: a
 * partial run would drop the other suites from the latest checkpoint.
 */
export function parseCliArgs(argv: readonly string[]): CliOptions {
  let record = false;
  let id: string | undefined;
  let label: string | undefined;
  let samples = 7;
  let pr: number | undefined;
  let outputPath = DEFAULT_LEDGER_PATH;
  const suiteIds: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--record") {
      record = true;
      continue;
    }
    const value = requireFlagValue(argv, i, arg);
    i++;
    switch (arg) {
      case "--id":
        id = value;
        break;
      case "--label":
        label = value;
        break;
      case "--samples":
        samples = parsePositiveInt(value, arg);
        break;
      case "--pr":
        pr = parsePositiveInt(value, arg);
        break;
      case "--output":
        outputPath = resolve(value);
        break;
      case "--suite":
        suiteIds.push(value);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (record && (id === undefined || label === undefined)) {
    throw new Error("--record requires --id and --label");
  }
  if (record && suiteIds.length > 0) {
    throw new Error("--record measures every suite; drop --suite");
  }

  return {
    record,
    id: id ?? UNRECORDED_RUN_ID,
    label: label ?? "Unrecorded run",
    samples,
    ...(pr === undefined ? {} : { pr }),
    outputPath,
    suiteIds,
  };
}
