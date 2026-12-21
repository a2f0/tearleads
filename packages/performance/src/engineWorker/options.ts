import { resolve } from "node:path";

export interface RecordOptions {
  readonly help: boolean;
  readonly id: string;
  readonly label: string;
  readonly pr: number | undefined;
  readonly benchPath: string;
  readonly coreWasmPath: string | undefined;
  readonly engineWasmPath: string | undefined;
  readonly ledgerPath: string;
  readonly top: number;
}

export const DEFAULT_TOP_CRATES = 12;

export const RECORD_USAGE = [
  "Usage: bun run perf:engine-worker:record -- --id <NNN-slug> --label <text> \\",
  "         --bench <report.json> [--core-wasm <core.json> --engine-wasm <engine.json>] [--pr <n>]",
  "",
  "  --bench <path>        perf:engine-worker --out-json report",
  "  --core-wasm <path>    perf:wasm-size -- --symbols --json output",
  "  --engine-wasm <path>  perf:wasm-size -- --engine --symbols --json output",
  `  --top <n>             Crate groups kept per artifact (default ${DEFAULT_TOP_CRATES})`,
  "  --ledger <path>       Ledger to append to (default results/engine-worker/benchmarks.json)",
  "  --pr <n>              Pull request that ships the checkpoint",
].join("\n");

const VALUE_FLAGS = [
  "--id",
  "--label",
  "--pr",
  "--bench",
  "--core-wasm",
  "--engine-wasm",
  "--ledger",
  "--top",
] as const;

type ValueFlag = (typeof VALUE_FLAGS)[number];

function isValueFlag(arg: string): arg is ValueFlag {
  return VALUE_FLAGS.some((flag) => flag === arg);
}

function positiveInt(value: string | undefined, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return parsed;
}

function readFlagValues(argv: readonly string[]): {
  readonly values: ReadonlyMap<ValueFlag, string>;
  readonly help: boolean;
} {
  const values = new Map<ValueFlag, string>();
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (!isValueFlag(arg)) throw new Error(`Unknown argument: ${arg}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${arg} requires a value`);
    }
    values.set(arg, value);
    i += 1;
  }
  return { values, help };
}

function optionalPositiveInt(
  value: string | undefined,
  flag: string,
): number | undefined {
  return value === undefined ? undefined : positiveInt(value, flag);
}

/** Parses recorder flags; relative paths resolve against `baseDir`. */
export function parseRecordArgs(
  argv: readonly string[],
  baseDir: string,
  defaultLedgerPath: string,
): RecordOptions {
  const { values, help } = readFlagValues(argv);
  if (help) {
    return {
      help,
      id: "",
      label: "",
      pr: undefined,
      benchPath: "",
      coreWasmPath: undefined,
      engineWasmPath: undefined,
      ledgerPath: defaultLedgerPath,
      top: DEFAULT_TOP_CRATES,
    };
  }
  const path = (flag: ValueFlag): string | undefined => {
    const value = values.get(flag);
    return value === undefined ? undefined : resolve(baseDir, value);
  };
  const id = values.get("--id") ?? "";
  const label = values.get("--label") ?? "";
  const benchPath = path("--bench") ?? "";
  if (id === "" || label === "" || benchPath === "") {
    throw new Error("--id, --label, and --bench are required");
  }
  const coreWasmPath = path("--core-wasm");
  const engineWasmPath = path("--engine-wasm");
  if ((coreWasmPath === undefined) !== (engineWasmPath === undefined)) {
    throw new Error("--core-wasm and --engine-wasm go together");
  }
  return {
    help,
    id,
    label,
    pr: optionalPositiveInt(values.get("--pr"), "--pr"),
    benchPath,
    coreWasmPath,
    engineWasmPath,
    ledgerPath: path("--ledger") ?? defaultLedgerPath,
    top:
      optionalPositiveInt(values.get("--top"), "--top") ?? DEFAULT_TOP_CRATES,
  };
}
