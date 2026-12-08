import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_WASM_GZIP_BUDGET_BYTES,
  diffWasmSizeReports,
  inspectWasmBinary,
  type WasmSizeDiff,
  type WasmSizeReport,
} from "./wasmBinaryInspect";

interface CliOptions {
  readonly wasmPath: string | undefined;
  readonly symbols: boolean;
  readonly top: number;
  readonly json: boolean;
  readonly outPath: string | undefined;
  readonly diffPath: string | undefined;
  readonly twiggy: boolean;
  readonly budgetGzipBytes: number;
}

const PKG_ROOT = resolve(import.meta.dir, "..");
const DEFAULT_WASM_PATH = resolve(PKG_ROOT, "pkg/tearleads_wasm_bg.wasm");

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

function parseArgs(argv: readonly string[]): CliOptions {
  const { TEARLEADS_WASM_MAX_GZIP_BYTES: envBudget } = process.env;
  const opts: MutableCliOptions = {
    wasmPath: undefined,
    symbols: false,
    top: 25,
    json: false,
    outPath: undefined,
    diffPath: undefined,
    twiggy: false,
    budgetGzipBytes: envBudget
      ? parsePositiveInt(envBudget, "TEARLEADS_WASM_MAX_GZIP_BYTES")
      : DEFAULT_WASM_GZIP_BUDGET_BYTES,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    const boolHandler = BOOL_FLAG_HANDLERS.get(arg);
    if (boolHandler) {
      boolHandler(opts);
      continue;
    }
    const valueHandler = VALUE_FLAG_HANDLERS.get(arg);
    if (!valueHandler) {
      throw new Error(`Unknown argument: ${arg}`);
    }
    const value = argv[i + 1];
    if (!value) throw new Error(`${arg} requires a value`);
    i += 1;
    valueHandler(opts, value);
  }
  if (opts.symbols && opts.wasmPath) {
    throw new Error("--symbols and --wasm cannot be combined");
  }
  if (opts.json && opts.twiggy) {
    throw new Error("--json and --twiggy cannot be combined");
  }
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

async function buildSymbolizedWasm(workDir: string): Promise<{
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
      "wasm32-unknown-unknown",
      "-p",
      "tearleads-wasm",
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
    "wasm32-unknown-unknown",
    "wasm-profiling",
    "tearleads_wasm.wasm",
  );
  const symbolizedPath = join(workDir, "tearleads_wasm.named.wasm");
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
  const strippedPath = join(workDir, "tearleads_wasm.stripped.wasm");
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

function formatBytes(bytes: number): string {
  const sign = bytes < 0 ? "-" : "";
  const abs = Math.abs(bytes);
  if (abs >= 1024 * 1024) {
    return `${sign}${(abs / (1024 * 1024)).toFixed(2)} MiB (${bytes.toLocaleString("en-US")} B)`;
  }
  return `${sign}${(abs / 1024).toFixed(1)} KiB (${bytes.toLocaleString("en-US")} B)`;
}

function formatSignedBytes(delta: number): string {
  return `${delta >= 0 ? "+" : ""}${delta.toLocaleString("en-US")} B`;
}

interface StrippedSizeSummary {
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly headroomGzipBytes: number;
}

function formatTextReport(
  report: WasmSizeReport,
  sourcePath: string,
  stripped?: StrippedSizeSummary,
  diff?: WasmSizeDiff,
): string {
  const gzipLine = stripped
    ? `Gzip (with names): ${formatBytes(report.gzipBytes)}`
    : `Gzip:     ${formatBytes(report.gzipBytes)} / budget ${report.budgetGzipBytes.toLocaleString("en-US")} B (headroom ${formatSignedBytes(report.headroomGzipBytes)})`;
  const lines: string[] = [
    `WASM Size Profile: ${sourcePath}`,
    `Raw:      ${formatBytes(report.rawBytes)}`,
    gzipLine,
    ...(stripped
      ? [
          `Stripped: ${formatBytes(stripped.rawBytes)} raw, ${formatBytes(stripped.gzipBytes)} gzip / budget ${report.budgetGzipBytes.toLocaleString("en-US")} B (headroom ${formatSignedBytes(stripped.headroomGzipBytes)})`,
        ]
      : []),
    `Code:     ${formatBytes(report.codeBytes)} across ${report.definedFunctions} defined functions (${report.importedFunctions} imported)`,
    `Symbols:  ${report.hasNameSection ? "present (custom name section)" : "stripped (re-run with --symbols for crate/function attribution)"}`,
    "",
    "Sections:",
    "| Section | Bytes | % Raw |",
    "| --- | ---: | ---: |",
    ...report.sections.map(
      (section) =>
        `| ${section.name} | ${section.bytes.toLocaleString("en-US")} | ${section.pctOfRaw.toFixed(2)}% |`,
    ),
    "",
    "Top crate/module groups (code section):",
    "| Crate / Module | Functions | Bytes | % Code |",
    "| --- | ---: | ---: | ---: |",
    ...report.crateGroups
      .slice(0, 20)
      .map(
        (group) =>
          `| ${group.crateGroup} | ${group.functionCount} | ${group.bytes.toLocaleString("en-US")} | ${group.pctOfCode.toFixed(2)}% |`,
      ),
    "",
    `Top ${report.topFunctions.length} functions (code section):`,
    "| Bytes | % Code | Crate / Module | Function |",
    "| ---: | ---: | --- | --- |",
    ...report.topFunctions.map(
      (fn) =>
        `| ${fn.bytes.toLocaleString("en-US")} | ${fn.pctOfCode.toFixed(2)}% | ${fn.crateGroup} | ${fn.name} |`,
    ),
  ];

  if (diff) {
    lines.push(
      "",
      `Diff vs baseline: raw ${formatSignedBytes(diff.rawDeltaBytes)}, gzip ${formatSignedBytes(diff.gzipDeltaBytes)}, code ${formatSignedBytes(diff.codeDeltaBytes)}`,
      "| Crate / Module | Base (B) | Current (B) | Delta (B) |",
      "| --- | ---: | ---: | ---: |",
      ...diff.crateGroups.map(
        (entry) =>
          `| ${entry.key} | ${entry.baseBytes.toLocaleString("en-US")} | ${entry.currentBytes.toLocaleString("en-US")} | ${formatSignedBytes(entry.deltaBytes)} |`,
      ),
      ...(diff.topFunctionDeltas.length > 0
        ? [
            "",
            "Top function deltas (captured top-N):",
            "| Function | Base (B) | Current (B) | Delta (B) |",
            "| --- | ---: | ---: | ---: |",
            ...diff.topFunctionDeltas.map(
              (entry) =>
                `| ${entry.key} | ${entry.baseBytes.toLocaleString("en-US")} | ${entry.currentBytes.toLocaleString("en-US")} | ${formatSignedBytes(entry.deltaBytes)} |`,
            ),
          ]
        : []),
    );
  }
  return lines.join("\n");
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
  console.log(formatTextReport(report, targetPath, stripped, diff));
  if (options.twiggy) {
    const twiggyOutput = runOptionalTwiggy(targetPath, options.top);
    if (twiggyOutput) {
      console.log(`\nTwiggy top ${options.top}:\n${twiggyOutput}`);
    }
  }
}

function parseBaselineReport(rawJson: string, path: string): WasmSizeReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new Error(
      `Invalid JSON in baseline report ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const candidate =
    typeof parsed === "object" && parsed !== null && "report" in parsed
      ? (parsed as { readonly report: unknown }).report
      : parsed;
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    !("rawBytes" in candidate) ||
    !("gzipBytes" in candidate) ||
    !("codeBytes" in candidate) ||
    !("sections" in candidate) ||
    !Array.isArray(candidate.sections) ||
    !("crateGroups" in candidate) ||
    !Array.isArray(candidate.crateGroups) ||
    !("topFunctions" in candidate) ||
    !Array.isArray(candidate.topFunctions)
  ) {
    throw new Error(
      `Baseline file ${path} is not a valid WasmSizeReport JSON (expected output from --out or --json)`,
    );
  }
  return candidate as WasmSizeReport;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const tempDir = options.symbols
    ? await mkdtemp(join(tmpdir(), "tearleads-wasm-profile-"))
    : undefined;
  try {
    const built = options.symbols
      ? await buildSymbolizedWasm(tempDir ?? tmpdir())
      : undefined;
    const targetPath =
      built?.symbolizedPath ?? options.wasmPath ?? DEFAULT_WASM_PATH;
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
          parseBaselineReport(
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
