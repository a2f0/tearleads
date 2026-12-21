/**
 * Loads and writes the Code Health history
 * (`packages/metrics/data/codeHealth.json`, written by
 * `scripts/collectCodeHealth.ts`). The reader is a closed schema: every
 * object must carry exactly the keys below.
 */

import { readFile } from "node:fs/promises";
import {
  ClosedRecord,
  type ParseField,
  recordOf,
  requireAscending,
} from "./codeHealthReader";
import {
  type AnalysisSample,
  ASSET_KEYS,
  BYTE_SIZE_KEYS,
  CODE_HEALTH_SCHEMA_VERSION,
  type CodeHealthDay,
  type CodeHealthHistory,
  type CodeHealthSampling,
  type Counts,
  DEPENDENCY_COUNT_KEYS,
  DESLOP_KEYS,
  type DependencyReading,
  type DirectoryLines,
  type DuplicationReading,
  type FootprintSample,
  type PackageCount,
  type SampleCadence,
  SCHEMA_KEYS,
  SOURCE_SHAPE_KEYS,
  STATE_MACHINE_KEYS,
  TEST_COUNT_KEYS,
  type TestScaleReading,
  TIMING_KEYS,
} from "./codeHealthTypes";

/** A reader for an object made only of the counts in `keys`. */
function countsOf<K extends string>(keys: readonly K[]): ParseField<Counts<K>> {
  return (value, path) => new ClosedRecord(value, path, keys).counts(keys);
}

function parseCadence(value: unknown, path: string): SampleCadence {
  if (value === "weekly" || value === "monthly") return value;
  throw new Error(`Expected "weekly" or "monthly" at ${path}`);
}

function parseSampling(value: unknown, path: string): CodeHealthSampling {
  const fields = new ClosedRecord(value, path, [
    "days",
    "analysis",
    "footprint",
  ]);
  if (fields.value("days") !== "daily") {
    throw new Error(`Expected "daily" at ${fields.at("days")}`);
  }
  return {
    days: "daily",
    analysis: parseCadence(fields.value("analysis"), fields.at("analysis")),
    footprint: parseCadence(fields.value("footprint"), fields.at("footprint")),
  };
}

function parseDirectoryLines(value: unknown, path: string): DirectoryLines {
  const fields = new ClosedRecord(value, path, ["directory", "lines"]);
  return { directory: fields.label("directory"), lines: fields.int("lines") };
}

const DUPLICATION_COUNT_KEYS = [
  "threshold",
  "directories",
  "totalLines",
] as const;

function parseDuplication(value: unknown, path: string): DuplicationReading {
  const fields = new ClosedRecord(value, path, [
    ...DUPLICATION_COUNT_KEYS,
    "top",
  ]);
  return {
    ...fields.counts(DUPLICATION_COUNT_KEYS),
    top: fields.list("top", parseDirectoryLines),
  };
}

function parseTests(value: unknown, path: string): TestScaleReading {
  const fields = new ClosedRecord(value, path, [...TEST_COUNT_KEYS, "timings"]);
  return {
    ...fields.counts(TEST_COUNT_KEYS),
    timings: fields.nullable("timings", countsOf(TIMING_KEYS)),
  };
}

function parseDay(value: unknown, path: string): CodeHealthDay {
  const fields = new ClosedRecord(value, path, [
    "date",
    "revision",
    "duplication",
    "sourceShape",
    "schema",
    "tests",
  ]);
  return {
    date: fields.date("date"),
    revision: fields.revision("revision"),
    duplication: fields.nullable("duplication", parseDuplication),
    sourceShape: fields.nullable("sourceShape", countsOf(SOURCE_SHAPE_KEYS)),
    schema: new ClosedRecord(
      fields.value("schema"),
      fields.at("schema"),
      SCHEMA_KEYS,
    ).nullableCounts(SCHEMA_KEYS),
    tests: parseTests(fields.value("tests"), fields.at("tests")),
  };
}

function parsePackageCount(value: unknown, path: string): PackageCount {
  const fields = new ClosedRecord(value, path, ["package", "count"]);
  return { package: fields.label("package"), count: fields.int("count") };
}

function parseDependencies(value: unknown, path: string): DependencyReading {
  const fields = new ClosedRecord(value, path, [
    ...DEPENDENCY_COUNT_KEYS,
    "subsystems",
    "maxFanIn",
    "maxFanOut",
  ]);
  return {
    ...fields.counts(DEPENDENCY_COUNT_KEYS),
    subsystems: fields.nullableInt("subsystems"),
    maxFanIn: fields.nullable("maxFanIn", parsePackageCount),
    maxFanOut: fields.nullable("maxFanOut", parsePackageCount),
  };
}

function parseAnalysis(value: unknown, path: string): AnalysisSample {
  const fields = new ClosedRecord(value, path, [
    "date",
    "revision",
    "deslop",
    "stateMachines",
    "dependencies",
  ]);
  return {
    date: fields.date("date"),
    revision: fields.revision("revision"),
    deslop: fields.nullable("deslop", countsOf(DESLOP_KEYS)),
    stateMachines: fields.nullable(
      "stateMachines",
      countsOf(STATE_MACHINE_KEYS),
    ),
    dependencies: fields.nullable("dependencies", parseDependencies),
  };
}

function parseFootprint(value: unknown, path: string): FootprintSample {
  const fields = new ClosedRecord(value, path, [
    "date",
    "revision",
    ...ASSET_KEYS,
  ]);
  const parseSize = countsOf(BYTE_SIZE_KEYS);
  return {
    date: fields.date("date"),
    revision: fields.revision("revision"),
    ...recordOf(ASSET_KEYS, (key) => fields.nullable(key, parseSize)),
  };
}

export function parseCodeHealthHistory(text: string): CodeHealthHistory {
  const fields = new ClosedRecord(JSON.parse(text), "root", [
    "schemaVersion",
    "generatedAt",
    "sampling",
    "days",
    "analysis",
    "footprint",
  ]);
  const schemaVersion = fields.value("schemaVersion");
  if (schemaVersion !== CODE_HEALTH_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported code health schemaVersion: ${String(schemaVersion)}`,
    );
  }
  const history: CodeHealthHistory = {
    schemaVersion: CODE_HEALTH_SCHEMA_VERSION,
    generatedAt: fields.string("generatedAt"),
    sampling: parseSampling(fields.value("sampling"), fields.at("sampling")),
    days: fields.list("days", parseDay),
    analysis: fields.list("analysis", parseAnalysis),
    footprint: fields.list("footprint", parseFootprint),
  };
  requireAscending(history.days, (day) => day.date, "days");
  requireAscending(history.analysis, (sample) => sample.date, "analysis");
  requireAscending(history.footprint, (sample) => sample.date, "footprint");
  return history;
}

export async function loadCodeHealthHistory(
  filePath: string,
): Promise<CodeHealthHistory> {
  return parseCodeHealthHistory(await readFile(filePath, "utf8"));
}

function jsonArray(
  name: string,
  entries: readonly unknown[],
  separator: string,
): string {
  if (entries.length === 0) return `  "${name}": []${separator}`;
  const lines = entries.map((entry) => `    ${JSON.stringify(entry)}`);
  return [`  "${name}": [`, lines.join(",\n"), `  ]${separator}`].join("\n");
}

/** One line per day and sample so new commit days append as small diffs. */
export function formatCodeHealthHistory(history: CodeHealthHistory): string {
  return [
    "{",
    `  "schemaVersion": ${history.schemaVersion},`,
    `  "generatedAt": ${JSON.stringify(history.generatedAt)},`,
    `  "sampling": ${JSON.stringify(history.sampling)},`,
    jsonArray("days", history.days, ","),
    jsonArray("analysis", history.analysis, ","),
    jsonArray("footprint", history.footprint, ""),
    "}",
    "",
  ].join("\n");
}
