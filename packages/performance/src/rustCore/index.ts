import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseCliArgs } from "./cli";
import {
  assertRunCanBeRecorded,
  collectJsBaselines,
  parseExistingLedger,
  upsertBenchmarkRun,
} from "./ledger";
import { formatReport } from "./report";
import { runRustCoreBenchmarks } from "./runner";
import type { RustCoreBenchmarkLedger } from "./schema";
import type { BenchmarkSuite } from "./suite";
import { BENCHMARK_SUITES } from "./suites";

async function readExistingLedger(
  path: string,
): Promise<RustCoreBenchmarkLedger | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return null;
    }
    throw error;
  }
  return parseExistingLedger(raw, path);
}

function selectSuites(suiteIds: readonly string[]): readonly BenchmarkSuite[] {
  if (suiteIds.length === 0) return BENCHMARK_SUITES;
  const known = BENCHMARK_SUITES.map((suite) => suite.id);
  for (const id of suiteIds) {
    if (!known.includes(id)) {
      throw new Error(
        `Unknown suite '${id}'; expected one of ${known.join(", ")}`,
      );
    }
  }
  return BENCHMARK_SUITES.filter((suite) => suiteIds.includes(suite.id));
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  const existing = await readExistingLedger(options.outputPath);
  if (options.record) assertRunCanBeRecorded(existing, options.id);

  const entry = await runRustCoreBenchmarks({
    id: options.id,
    label: options.label,
    samples: options.samples,
    ...(options.pr === undefined ? {} : { pr: options.pr }),
    suites: selectSuites(options.suiteIds),
    jsBaselines: collectJsBaselines(existing, options.id),
  });

  console.log(formatReport(entry));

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
