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

interface ParsedFlags {
  record: boolean;
  id: string | undefined;
  label: string | undefined;
  samples: number;
  pr: number | undefined;
  outputPath: string;
  readonly suiteIds: string[];
}

/** How each value-taking flag is stored. */
const VALUE_FLAGS: ReadonlyMap<
  string,
  (flags: ParsedFlags, value: string) => void
> = new Map([
  [
    "--id",
    (flags, value) => {
      flags.id = value;
    },
  ],
  [
    "--label",
    (flags, value) => {
      flags.label = value;
    },
  ],
  [
    "--samples",
    (flags, value) => {
      flags.samples = parsePositiveInt(value, "--samples");
    },
  ],
  [
    "--pr",
    (flags, value) => {
      flags.pr = parsePositiveInt(value, "--pr");
    },
  ],
  [
    "--output",
    (flags, value) => {
      flags.outputPath = resolve(value);
    },
  ],
  [
    "--suite",
    (flags, value) => {
      flags.suiteIds.push(value);
    },
  ],
]);

function readFlags(argv: readonly string[]): ParsedFlags {
  const flags: ParsedFlags = {
    record: false,
    id: undefined,
    label: undefined,
    samples: 7,
    pr: undefined,
    outputPath: DEFAULT_LEDGER_PATH,
    suiteIds: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--record") {
      flags.record = true;
      continue;
    }
    const store = VALUE_FLAGS.get(arg);
    if (!store) {
      throw new Error(`Unknown argument: ${arg}`);
    }
    store(flags, requireFlagValue(argv, i, arg));
    i++;
  }
  return flags;
}

/**
 * Each operation's backend is declared in its suite file, so there is no
 * backend flag. A recorded run names itself and measures every suite: a
 * partial run would drop the other suites from the latest checkpoint.
 */
export function parseCliArgs(argv: readonly string[]): CliOptions {
  const flags = readFlags(argv);
  if (flags.record && (flags.id === undefined || flags.label === undefined)) {
    throw new Error("--record requires --id and --label");
  }
  if (flags.record && flags.suiteIds.length > 0) {
    throw new Error("--record measures every suite; drop --suite");
  }

  return {
    record: flags.record,
    id: flags.id ?? UNRECORDED_RUN_ID,
    label: flags.label ?? "Unrecorded run",
    samples: flags.samples,
    ...(flags.pr === undefined ? {} : { pr: flags.pr }),
    outputPath: flags.outputPath,
    suiteIds: flags.suiteIds,
  };
}
