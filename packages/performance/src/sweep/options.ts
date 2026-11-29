import {
  isSweepSuiteName,
  type SweepSuiteName,
  sweepSuiteNames,
} from "./suites";

export interface SweepOptions {
  /** The suites to run, in sweep order. */
  readonly suites: readonly SweepSuiteName[];
  /** An earlier canary report for the inventory and plan screen to read. */
  readonly canaries?: string;
  /** `postgres://user@host:port`, without a database name. */
  readonly postgres?: string;
}

export const sweepUsage = `Usage:
  bun run perf:sweep [--suite <name>]... [--canaries <report.json>] [--postgres <url>]

Runs the measurement suites one at a time with the arguments every epoch
checkpoint uses, and saves a manifest that \`perf:epoch record --sweep\` reads.

  --suite <name>      One of ${sweepSuiteNames.join(", ")}.
                      Repeat to run several; the default is all eight.
  --canaries <path>   Reuse this canary report for the inventory and the plan
                      screen when the canaries are not part of this sweep.
  --postgres <url>    Server for the scratch databases, without a database
                      name (default: postgres://$USER@localhost:5432).`;

function nextValue(
  args: readonly string[],
  index: number,
  flag: string,
): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--"))
    throw new Error(`${flag} requires a value.`);
  return value;
}

function parseSuite(name: string): SweepSuiteName {
  if (!isSweepSuiteName(name))
    throw new Error(
      `Unknown suite '${name}'; expected one of ${sweepSuiteNames.join(", ")}.`,
    );
  return name;
}

export function parseSweepOptions(
  args: readonly string[],
): SweepOptions | null {
  if (args.includes("--help") || args.includes("-h")) return null;
  const chosen = new Set<SweepSuiteName>();
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const arg = args[i] ?? "";
    if (arg !== "--suite" && arg !== "--canaries" && arg !== "--postgres")
      throw new Error(`Unknown option: ${arg}`);
    const value = nextValue(args, i, arg);
    if (arg === "--suite") chosen.add(parseSuite(value));
    else values.set(arg, value);
  }
  const suites =
    chosen.size === 0
      ? [...sweepSuiteNames]
      : sweepSuiteNames.filter((name) => chosen.has(name));
  const canaries = values.get("--canaries");
  const postgres = values.get("--postgres")?.replace(/\/+$/u, "");
  if (canaries !== undefined && suites.includes("canaries"))
    throw new Error(
      "--canaries names an earlier report; drop it or the canaries suite.",
    );
  return {
    suites,
    ...(canaries !== undefined ? { canaries } : {}),
    ...(postgres !== undefined ? { postgres } : {}),
  };
}
