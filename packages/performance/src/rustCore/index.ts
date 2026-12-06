import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { repositoryRoot } from "../reportFiles";
import { runRustCoreBenchmarks } from "./runner";
import type {
  ActiveCryptoBackend,
  RustCoreBenchmarkLedger,
  RustCoreRunEntry,
} from "./schema";
import { upsertBenchmarkRun } from "./stats";

const DEFAULT_LEDGER_PATH = resolve(
  repositoryRoot,
  "packages/performance/results/rust-core/benchmarks.json",
);

interface CliOptions {
  readonly record: boolean;
  readonly id: string;
  readonly label: string;
  readonly samples: number;
  readonly activeBackend: ActiveCryptoBackend;
  readonly pr?: number;
  readonly outputPath: string;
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

function parseBackend(value: string): ActiveCryptoBackend {
  if (value === "js" || value === "rust-wasm") {
    return value;
  }
  throw new Error("--backend must be 'js' or 'rust-wasm'");
}

interface MutableCliState {
  record: boolean;
  id: string;
  label: string;
  samples: number;
  activeBackend: ActiveCryptoBackend;
  pr: number | undefined;
  outputPath: string;
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  const state: MutableCliState = {
    record: false,
    id: "000-pqc-core-baseline",
    label: "Baseline JS (@noble/post-quantum) vs @tearleads/core Rust/WASM",
    samples: 7,
    activeBackend: "js",
    pr: undefined,
    outputPath: DEFAULT_LEDGER_PATH,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--record") {
      state.record = true;
      continue;
    }
    const value = requireFlagValue(argv, i, arg);
    i++;
    switch (arg) {
      case "--id":
        state.id = value;
        break;
      case "--label":
        state.label = value;
        break;
      case "--samples":
        state.samples = parsePositiveInt(value, arg);
        break;
      case "--backend":
        state.activeBackend = parseBackend(value);
        break;
      case "--pr":
        state.pr = parsePositiveInt(value, arg);
        break;
      case "--output":
        state.outputPath = resolve(value);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    record: state.record,
    id: state.id,
    label: state.label,
    samples: state.samples,
    activeBackend: state.activeBackend,
    ...(state.pr === undefined ? {} : { pr: state.pr }),
    outputPath: state.outputPath,
  };
}

function isLedgerObject(value: unknown): value is RustCoreBenchmarkLedger {
  return (
    typeof value === "object" &&
    value !== null &&
    "runs" in value &&
    Array.isArray(value.runs)
  );
}

async function readExistingLedger(
  path: string,
): Promise<RustCoreBenchmarkLedger | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return isLedgerObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function formatReportTable(entry: RustCoreRunEntry): string {
  const lines = [
    `Rust/WASM Core Benchmark: ${entry.id} (${entry.label})`,
    `WASM size: ${(entry.wasm.gzipBytes / 1024).toFixed(1)} KB gzip (${(entry.wasm.rawBytes / 1024).toFixed(1)} KB raw)`,
    `Geo-mean speedup (Rust/WASM vs JS): ${entry.geoMeanSpeedup.toFixed(2)}x`,
    "",
    "| Operation | JS baseline (ms) | Rust/WASM (ms) | Active crypto (ms) | Speedup | Backend |",
    "| --- | ---: | ---: | ---: | ---: | --- |",
    ...entry.operations.map(
      (op) =>
        `| ${op.label} | ${op.jsBaselineMs.toFixed(3)} | ${op.rustWasmMs.toFixed(3)} | ${op.activeCryptoMs.toFixed(3)} | ${op.speedup.toFixed(2)}x | ${op.activeBackend} |`,
    ),
  ];
  return lines.join("\n");
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  const existing = await readExistingLedger(options.outputPath);
  const firstRun = existing?.runs[0];
  const baselineJsById: Record<string, number> = {};
  if (firstRun) {
    for (const op of firstRun.operations) {
      baselineJsById[op.id] = op.jsBaselineMs;
    }
  }

  const entry = await runRustCoreBenchmarks({
    id: options.id,
    label: options.label,
    samples: options.samples,
    activeBackend: options.activeBackend,
    ...(options.pr === undefined ? {} : { pr: options.pr }),
    baselineJsById,
  });

  console.log(formatReportTable(entry));

  if (options.record) {
    const updated = upsertBenchmarkRun(existing, entry);
    await mkdir(dirname(options.outputPath), { recursive: true });
    await writeFile(
      options.outputPath,
      `${JSON.stringify(updated, null, 2)}\n`,
      "utf8",
    );
    console.log(`\nRecorded run '${entry.id}' to ${options.outputPath}`);
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
