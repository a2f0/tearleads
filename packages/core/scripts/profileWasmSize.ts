import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_ENGINE_WASM_GZIP_BUDGET_BYTES,
  DEFAULT_WASM_GZIP_BUDGET_BYTES,
  diffWasmSizeReports,
  inspectWasmBinary,
  type WasmSizeDiff,
  type WasmSizeReport,
} from "./wasmBinaryInspect";
import {
  formatWasmSizeTextReport,
  parseWasmBaselineReport,
  type StrippedSizeSummary,
} from "./wasmSizeReportFormat";

interface CliOptions {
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
const WASM_TARGETS = {
  core: {
    crate: "tearleads-wasm",
    defaultPath: resolve(PKG_ROOT, "pkg/tearleads_wasm_bg.wasm"),
    defaultBudget: DEFAULT_WASM_GZIP_BUDGET_BYTES,
    budgetEnv: "TEARLEADS_WASM_MAX_GZIP_BYTES",
    triple: "wasm32-unknown-unknown",
    artifact: "tearleads_wasm.wasm",
  },
  engine: {
    crate: "tearleads-engine-wasm",
    defaultPath: resolve(PKG_ROOT, "pkg/engine/tearleads_engine_wasm.wasm"),
    defaultBudget: DEFAULT_ENGINE_WASM_GZIP_BUDGET_BYTES,
    budgetEnv: "TEARLEADS_ENGINE_WASM_MAX_GZIP_BYTES",
    triple: "wasm32-wasip1",
    artifact: "tearleads_engine_wasm.wasm",
  },
} as const;

function parsePositiveInt(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return parsed;
}

type MutableCliOptions = {
  -readonly [K in keyof CliOptions]: CliOptions[K];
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

function resolveDefaultBudget(engine: boolean): number {
  const target = engine ? WASM_TARGETS.engine : WASM_TARGETS.core;
  const envBudget = process.env[target.budgetEnv];
  return envBudget
    ? parsePositiveInt(envBudget, target.budgetEnv)
    : target.defaultBudget;
}

function validateCliOptions(opts: CliOptions): void {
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

function parseArgs(argv: readonly string[]): CliOptions {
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
    opts.budgetGzipBytes = resolveDefaultBudget(opts.engine);
  }
  validateCliOptions(opts);
  return opts;
}

function runOrThrow(
  command: string,
  args: readonly string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): void {
  const result = spawnSync(command, [...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
    ...(env === undefined ? {} : { env }),
  });
  if (result.error) {
    throw new Error(`Failed to spawn ${command}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = result.stderr?.trim() || result.stdout?.trim() || "";
    throw new Error(
      `${command} ${args.join(" ")} failed (exit ${result.status ?? "null"})${detail ? `:\n${detail}` : ""}`,
    );
  }
}

function buildWasmCargoEnv(): NodeJS.ProcessEnv {
  const us = "\x1f";
  const {
    CARGO_HOME: envCargoHome,
    HOME: envHome,
    CARGO_ENCODED_RUSTFLAGS: envEncoded,
    RUSTFLAGS: envRustflags,
  } = process.env;
  const cargoHome = envCargoHome || join(envHome || "", ".cargo");
  const existing = envEncoded
    ? envEncoded.split(us).filter(Boolean)
    : (envRustflags?.trim().split(/\s+/).filter(Boolean) ?? []);
  const encoded = [
    ...existing,
    `--remap-path-prefix=${cargoHome}=/cargo`,
    `--remap-path-prefix=${PKG_ROOT}=.`,
  ].join(us);
  return {
    ...process.env,
    CARGO_ENCODED_RUSTFLAGS: encoded,
  };
}

async function buildSymbolizedWasm(
  workDir: string,
  target: (typeof WASM_TARGETS)[keyof typeof WASM_TARGETS],
): Promise<{
  readonly symbolizedPath: string;
  readonly strippedPath: string;
}> {
  runOrThrow(
    "cargo",
    [
      "build",
      "--locked",
      "--profile",
      "wasm-profiling",
      "--target",
      target.triple,
      "-p",
      target.crate,
    ],
    PKG_ROOT,
    buildWasmCargoEnv(),
  );
  const { CARGO_TARGET_DIR: cargoTargetDir } = process.env;
  const targetDir = cargoTargetDir
    ? resolve(cargoTargetDir)
    : resolve(PKG_ROOT, "target");
  const rawWasm = join(
    targetDir,
    target.triple,
    "wasm-profiling",
    target.artifact,
  );
  const stem = target.artifact.replace(/\.wasm$/, "");
  const symbolizedPath = join(workDir, `${stem}.named.wasm`);
  runOrThrow(
    "wasm-opt",
    [
      "-Oz",
      "--one-caller-inline-max-function-size=20",
      "--debuginfo",
      "--strip-dwarf",
      "--enable-bulk-memory",
      "--enable-bulk-memory-opt",
      "--enable-nontrapping-float-to-int",
      rawWasm,
      "-o",
      symbolizedPath,
    ],
    PKG_ROOT,
  );
  const strippedPath = join(workDir, `${stem}.stripped.wasm`);
  runOrThrow(
    "wasm-opt",
    [
      "--strip-debug",
      "--enable-bulk-memory",
      "--enable-bulk-memory-opt",
      "--enable-nontrapping-float-to-int",
      symbolizedPath,
      "-o",
      strippedPath,
    ],
    PKG_ROOT,
  );
  return { symbolizedPath, strippedPath };
}

function runOptionalTwiggy(wasmPath: string, top: number): string | null {
  const probe = spawnSync("twiggy", ["top", "-n", String(top), wasmPath], {
    encoding: "utf8",
  });
  if (probe.error) {
    return "Note: `twiggy` is not installed in PATH; install with `cargo install twiggy` for dominator-tree analysis.";
  }
  if (probe.status !== 0) {
    return `twiggy exited with status ${probe.status}: ${probe.stderr}`;
  }
  return probe.stdout.trim();
}

async function measureStripped(
  strippedPath: string,
  budgetGzipBytes: number,
): Promise<StrippedSizeSummary> {
  const strippedBytes = new Uint8Array(await readFile(strippedPath));
  const strippedGzipBytes = Bun.gzipSync(strippedBytes).byteLength;
  return {
    rawBytes: strippedBytes.byteLength,
    gzipBytes: strippedGzipBytes,
    headroomGzipBytes: budgetGzipBytes - strippedGzipBytes,
  };
}

function emitReportOutput(
  options: CliOptions,
  targetPath: string,
  report: WasmSizeReport,
  stripped: StrippedSizeSummary | undefined,
  diff: WasmSizeDiff | undefined,
): void {
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          report,
          ...(stripped ? { stripped } : {}),
          ...(diff ? { diff } : {}),
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log(formatWasmSizeTextReport(report, targetPath, stripped, diff));
  if (options.twiggy) {
    const twiggyOutput = runOptionalTwiggy(targetPath, options.top);
    if (twiggyOutput) {
      console.log(`\nTwiggy top ${options.top}:\n${twiggyOutput}`);
    }
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const tempDir = options.symbols
    ? await mkdtemp(join(tmpdir(), "tearleads-wasm-profile-"))
    : undefined;
  try {
    const target = options.engine ? WASM_TARGETS.engine : WASM_TARGETS.core;
    const built = options.symbols
      ? await buildSymbolizedWasm(tempDir ?? tmpdir(), target)
      : undefined;
    const targetPath =
      built?.symbolizedPath ?? options.wasmPath ?? target.defaultPath;
    const bytes = new Uint8Array(await readFile(targetPath));
    const report = inspectWasmBinary(bytes, {
      topFunctions: options.top,
      budgetGzipBytes: options.budgetGzipBytes,
    });
    const stripped = built
      ? await measureStripped(built.strippedPath, report.budgetGzipBytes)
      : undefined;
    const diff = options.diffPath
      ? diffWasmSizeReports(
          parseWasmBaselineReport(
            await readFile(options.diffPath, "utf8"),
            options.diffPath,
          ),
          report,
          options.top,
        )
      : undefined;
    if (options.outPath) {
      await writeFile(options.outPath, `${JSON.stringify(report, null, 2)}\n`);
    }
    emitReportOutput(options, targetPath, report, stripped, diff);
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}

await main();
