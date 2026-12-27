import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { emptyBacktracePrinter } from "./wasmBacktracePrinter";
import {
  diffWasmSizeReports,
  inspectWasmBinary,
  type WasmSizeDiff,
  type WasmSizeReport,
} from "./wasmBinaryInspect";
import {
  nameFunctionsByPosition,
  restoreFunctionNames,
} from "./wasmFunctionOrder";
import { assertStackBelowData } from "./wasmMemoryLayout";
import {
  type ProfileWasmCliOptions,
  parseProfileWasmArgs,
  WASM_PROFILE_TARGETS,
  type WasmProfileTarget,
} from "./wasmSizeCliArgs";
import {
  formatWasmSizeTextReport,
  parseWasmBaselineReport,
  type StrippedSizeSummary,
} from "./wasmSizeReportFormat";

const PKG_ROOT = resolve(import.meta.dir, "..");
const WASM_FEATURES = [
  "--enable-bulk-memory",
  "--enable-bulk-memory-opt",
  "--enable-nontrapping-float-to-int",
];
const SIZE_OPTIONS = [
  "--low-memory-unused",
  "--one-caller-inline-max-function-size=10",
  "--reorder-functions",
  "--dealign",
];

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
    "-C",
    "llvm-args=--max-store-memcpy=1",
    "-C",
    "llvm-args=--max-store-memmove=1",
    "-C",
    "llvm-args=--max-store-memset=1",
  ].join(us);
  return {
    ...process.env,
    CARGO_ENCODED_RUSTFLAGS: encoded,
  };
}

/** Replaces the module at `path` with `rewrite` of it. */
async function rewriteWasm(
  path: string,
  rewrite: (bytes: Uint8Array) => Uint8Array,
): Promise<void> {
  await writeFile(path, rewrite(new Uint8Array(await readFile(path))));
}

/** Builds the control flow again as buildEngineWasm.sh does, keeping the names. */
function rebuildControlFlow(path: string, rounds: number): void {
  for (let round = 0; round < rounds; round += 1) {
    runOrThrow(
      "wasm-opt",
      [
        "--flatten",
        "--rereloop",
        "-Oz",
        "-Oz",
        "--merge-similar-functions",
        ...SIZE_OPTIONS,
        "--debuginfo",
        ...WASM_FEATURES,
        path,
        "-o",
        path,
      ],
      PKG_ROOT,
    );
  }
}

/** Orders functions as both WASM builds do, keeping their own names. */
async function orderFunctions(path: string): Promise<void> {
  for (let round = 0; round < 2; round += 1) {
    await rewriteWasm(path, nameFunctionsByPosition);
    runOrThrow(
      "wasm-opt",
      [
        "--optimize-level=2",
        "--shrink-level=2",
        "--reorder-functions-by-name",
        "--debuginfo",
        ...WASM_FEATURES,
        path,
        "-o",
        path,
      ],
      PKG_ROOT,
    );
    await rewriteWasm(path, restoreFunctionNames);
  }
}

async function buildSymbolizedWasm(
  workDir: string,
  target: WasmProfileTarget,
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
  assertStackBelowData(new Uint8Array(await readFile(rawWasm)));
  const stem = target.artifact.replace(/\.wasm$/, "");
  const linkedPath = join(workDir, `${stem}.linked.wasm`);
  await copyFile(rawWasm, linkedPath);
  if (target.printsBacktraces) {
    await rewriteWasm(linkedPath, emptyBacktracePrinter);
  }
  const symbolizedPath = join(workDir, `${stem}.named.wasm`);
  runOrThrow(
    "wasm-opt",
    [
      "-Oz",
      "--converge",
      "--merge-similar-functions",
      ...SIZE_OPTIONS,
      "--strip-producers",
      "--debuginfo",
      "--strip-dwarf",
      ...WASM_FEATURES,
      linkedPath,
      "-o",
      symbolizedPath,
    ],
    PKG_ROOT,
  );
  rebuildControlFlow(symbolizedPath, target.reloopRounds);
  await orderFunctions(symbolizedPath);
  const strippedPath = join(workDir, `${stem}.stripped.wasm`);
  runOrThrow(
    "wasm-opt",
    [
      "--strip-debug",
      "--optimize-level=2",
      "--shrink-level=2",
      ...WASM_FEATURES,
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
  options: ProfileWasmCliOptions,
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
  const options = parseProfileWasmArgs(process.argv.slice(2));
  const tempDir = options.symbols
    ? await mkdtemp(join(tmpdir(), "tearleads-wasm-profile-"))
    : undefined;
  try {
    const target = options.engine
      ? WASM_PROFILE_TARGETS.engine
      : WASM_PROFILE_TARGETS.core;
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
