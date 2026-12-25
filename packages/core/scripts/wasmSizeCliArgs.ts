import { resolve } from "node:path";
import {
  DEFAULT_ENGINE_WASM_GZIP_BUDGET_BYTES,
  DEFAULT_WASM_GZIP_BUDGET_BYTES,
} from "./wasmBinaryInspect";

export interface WasmProfileTarget {
  readonly crate: string;
  readonly defaultPath: string;
  readonly defaultBudget: number;
  readonly budgetEnv: string;
  readonly triple: string;
  readonly artifact: string;
  /** Whether the build of this module empties what prints a backtrace. */
  readonly printsBacktraces: boolean;
  /** How often the build of this module builds its control flow again. */
  readonly reloopRounds: number;
}

export interface ProfileWasmCliOptions {
  readonly wasmPath: string | undefined;
  readonly engine: boolean;
  readonly symbols: boolean;
  readonly top: number;
  readonly json: boolean;
  readonly outPath: string | undefined;
  readonly diffPath: string | undefined;
  readonly twiggy: boolean;
  readonly budgetGzipBytes: number;
}

const PKG_ROOT = resolve(import.meta.dir, "..");

export const WASM_PROFILE_TARGETS: Readonly<
  Record<"core" | "engine", WasmProfileTarget>
> = {
  core: {
    crate: "tearleads-wasm",
    defaultPath: resolve(PKG_ROOT, "pkg/tearleads_wasm_bg.wasm"),
    defaultBudget: DEFAULT_WASM_GZIP_BUDGET_BYTES,
    budgetEnv: "TEARLEADS_WASM_MAX_GZIP_BYTES",
    triple: "wasm32-unknown-unknown",
    artifact: "tearleads_wasm.wasm",
    printsBacktraces: false,
    reloopRounds: 0,
  },
  engine: {
    crate: "tearleads-engine-wasm",
    defaultPath: resolve(PKG_ROOT, "pkg/engine/tearleads_engine_wasm.wasm"),
    defaultBudget: DEFAULT_ENGINE_WASM_GZIP_BUDGET_BYTES,
    budgetEnv: "TEARLEADS_ENGINE_WASM_MAX_GZIP_BYTES",
    triple: "wasm32-wasip1",
    artifact: "tearleads_engine_wasm.wasm",
    printsBacktraces: true,
    reloopRounds: 2,
  },
};

function parsePositiveInt(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return parsed;
}

type MutableCliOptions = {
  -readonly [K in keyof ProfileWasmCliOptions]: ProfileWasmCliOptions[K];
};

const VALUE_FLAG_HANDLERS: ReadonlyMap<
  string,
  (opts: MutableCliOptions, value: string) => void
> = new Map([
  [
    "--wasm",
    (opts, value) => {
      opts.wasmPath = resolve(value);
    },
  ],
  [
    "--top",
    (opts, value) => {
      opts.top = parsePositiveInt(value, "--top");
    },
  ],
  [
    "--out",
    (opts, value) => {
      opts.outPath = resolve(value);
    },
  ],
  [
    "--diff",
    (opts, value) => {
      opts.diffPath = resolve(value);
    },
  ],
  [
    "--budget-gzip",
    (opts, value) => {
      opts.budgetGzipBytes = parsePositiveInt(value, "--budget-gzip");
    },
  ],
]);

const BOOL_FLAG_HANDLERS: ReadonlyMap<
  string,
  (opts: MutableCliOptions) => void
> = new Map([
  [
    "--engine",
    (opts) => {
      opts.engine = true;
    },
  ],
  [
    "--symbols",
    (opts) => {
      opts.symbols = true;
    },
  ],
  [
    "--json",
    (opts) => {
      opts.json = true;
    },
  ],
  [
    "--twiggy",
    (opts) => {
      opts.twiggy = true;
    },
  ],
]);

function resolveDefaultBudget(engine: boolean, env: NodeJS.ProcessEnv): number {
  const target = engine
    ? WASM_PROFILE_TARGETS.engine
    : WASM_PROFILE_TARGETS.core;
  const envBudget = env[target.budgetEnv];
  return envBudget
    ? parsePositiveInt(envBudget, target.budgetEnv)
    : target.defaultBudget;
}

function validateCliOptions(opts: ProfileWasmCliOptions): void {
  if (opts.symbols && opts.wasmPath) {
    throw new Error("--symbols and --wasm cannot be combined");
  }
  if (opts.engine && opts.wasmPath) {
    throw new Error("--engine and --wasm cannot be combined");
  }
  if (opts.json && opts.twiggy) {
    throw new Error("--json and --twiggy cannot be combined");
  }
}

export function parseProfileWasmArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ProfileWasmCliOptions {
  let explicitBudget = false;
  const opts: MutableCliOptions = {
    wasmPath: undefined,
    engine: false,
    symbols: false,
    top: 25,
    json: false,
    outPath: undefined,
    diffPath: undefined,
    twiggy: false,
    budgetGzipBytes: DEFAULT_WASM_GZIP_BUDGET_BYTES,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    const boolHandler = BOOL_FLAG_HANDLERS.get(arg);
    if (boolHandler) {
      boolHandler(opts);
      continue;
    }
    const valueHandler = VALUE_FLAG_HANDLERS.get(arg);
    if (!valueHandler) throw new Error(`Unknown argument: ${arg}`);
    const value = argv[i + 1];
    if (!value) throw new Error(`${arg} requires a value`);
    i += 1;
    valueHandler(opts, value);
    if (arg === "--budget-gzip") explicitBudget = true;
  }
  if (!explicitBudget) {
    opts.budgetGzipBytes = resolveDefaultBudget(opts.engine, env);
  }
  validateCliOptions(opts);
  return opts;
}
