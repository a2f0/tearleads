#!/usr/bin/env bun
/**
 * Incrementally records Code Health history into
 * `packages/metrics/data/codeHealth.json`.
 *
 * Daily readings come from Git objects at the last first-parent commit of
 * each day (no checkout): the duplication and source-shape baselines, the
 * Drizzle Postgres snapshot, the generated SQLite reference, the OpenAPI
 * artifact, test file and case counts, and committed `test-timings.json`.
 *
 * Sampled readings check each sample commit out in one scratch worktree,
 * cache results by commit, and checkpoint the data file after every measured
 * sample: `agent-tool deslop` and `agent-tool state-machines` (this
 * checkout's pinned agent-tool, so every era is scored the same way) and that
 * commit's own `report:dependencies:json` (weekly by default), plus the built
 * client footprint (monthly by default). A command or build that fails on an
 * old commit records `null` instead of failing the run.
 */

import { existsSync, rmSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DayCommitTarget } from "../src/collectLinesLogic";
import {
  formatCodeHealthHistory,
  loadCodeHealthHistory,
  parseCodeHealthHistory,
} from "../src/health/codeHealth";
import {
  type CollectCodeHealthOptions,
  parseCollectCodeHealthArgs,
  planCodeHealthDays,
  planCollectionRun,
  selectSampleTargets,
} from "../src/health/codeHealthSampled";
import {
  BUN_TEST_CASE_PATTERN,
  classifyTestFiles,
  DUPLICATION_BASELINE_PATH,
  EMPTY_SCHEMA_READING,
  OPENAPI_PATHS,
  PLAYWRIGHT_TEST_PATTERN,
  RUST_TEST_PATTERN,
  SOURCE_SHAPE_BASELINE_PATH,
  SQLITE_REFERENCE_PATH,
  selectPostgresSchemaSource,
  sumGrepCounts,
  summarizeDuplicationBaseline,
  summarizeOpenApi,
  summarizePostgresSnapshot,
  summarizeSourceShapeBaseline,
  summarizeSqliteReference,
  summarizeTestTimings,
} from "../src/health/codeHealthStatic";
import {
  type AnalysisSample,
  CODE_HEALTH_SCHEMA_VERSION,
  type CodeHealthDay,
  type CodeHealthHistory,
  type FootprintSample,
  type SampleCadence,
  type SchemaReading,
} from "../src/health/codeHealthTypes";
import {
  collectSamples,
  measureAnalysis,
  measureFootprint,
  type SampleCheckout,
} from "./collectCodeHealthSamples";
import { listDailyCommitTargets, runCommand } from "./gitHistory";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(scriptDir, "..");
const repoRoot = resolve(packageDir, "..", "..");
const outputPath = join(packageDir, "data", "codeHealth.json");

function git(args: readonly string[]): string {
  return runCommand("git", args, repoRoot);
}

function readBlob(revision: string, path: string): string | null {
  try {
    return git(["show", `${revision}:${path}`]);
  } catch {
    return null;
  }
}

/** `git grep -c` exits 1 when nothing matches (zero); other failures throw. */
function grepCount(
  revision: string,
  pattern: string,
  pathspecs: readonly string[],
): number {
  try {
    return sumGrepCounts(
      git(["grep", "-c", "-E", pattern, revision, "--", ...pathspecs]),
    );
  } catch (error) {
    const status =
      error instanceof Error && "status" in error ? error.status : null;
    if (status === 1) return 0;
    throw error;
  }
}

function readJsonBlob<T>(
  revision: string,
  path: string | undefined,
  summarize: (text: string) => T | null,
): T | null {
  const text = path === undefined ? null : readBlob(revision, path);
  return text === null ? null : summarize(text);
}

function measureSchema(
  revision: string,
  paths: readonly string[],
): SchemaReading {
  const tracked = new Set(paths);
  const postgresSource = selectPostgresSchemaSource(paths);
  const postgres = readJsonBlob(
    revision,
    postgresSource?.snapshotPath,
    summarizePostgresSnapshot,
  );
  const sqlite = tracked.has(SQLITE_REFERENCE_PATH)
    ? readJsonBlob(revision, SQLITE_REFERENCE_PATH, summarizeSqliteReference)
    : null;
  const openApiPath = OPENAPI_PATHS.find((path) => tracked.has(path));
  const openApi = readJsonBlob(revision, openApiPath, summarizeOpenApi);
  return {
    ...EMPTY_SCHEMA_READING,
    ...(postgres && postgresSource
      ? {
          postgresTables: postgres.tables,
          postgresIndexes: postgres.indexes,
          postgresMigrations: postgresSource.migrations,
        }
      : {}),
    ...(sqlite
      ? { sqliteTables: sqlite.tables, sqliteMigrations: sqlite.migrations }
      : {}),
    ...(openApi
      ? {
          openApiOperations: openApi.operations,
          openApiSchemas: openApi.schemas,
          openApiResponseFields: openApi.responseFields,
        }
      : {}),
  };
}

function measureDay(target: DayCommitTarget): CodeHealthDay {
  const { revision } = target;
  const paths = git(["ls-tree", "-r", "--name-only", revision])
    .split("\n")
    .filter(Boolean);
  const tracked = new Set(paths);
  const baseline = <T>(path: string, summarize: (text: string) => T | null) =>
    tracked.has(path) ? readJsonBlob(revision, path, summarize) : null;
  const inventory = classifyTestFiles(paths);
  const timingTexts = inventory.testTimings.flatMap(
    (path) => readBlob(revision, path) ?? [],
  );
  return {
    date: target.date,
    revision,
    duplication: baseline(
      DUPLICATION_BASELINE_PATH,
      summarizeDuplicationBaseline,
    ),
    sourceShape: baseline(
      SOURCE_SHAPE_BASELINE_PATH,
      summarizeSourceShapeBaseline,
    ),
    schema: measureSchema(revision, paths),
    tests: {
      bunTestFiles: inventory.bunTestFiles.length,
      bunTestCases: grepCount(revision, BUN_TEST_CASE_PATTERN, [
        "*.test.ts",
        "*.test.tsx",
        "*.test.js",
        "*.test.mjs",
      ]),
      rustTests: grepCount(revision, RUST_TEST_PATTERN, ["*.rs"]),
      playwrightSpecs: inventory.playwrightSpecs.length,
      playwrightTests: grepCount(revision, PLAYWRIGHT_TEST_PATTERN, [
        "*.spec.ts",
        "*.spec.tsx",
      ]),
      timings: summarizeTestTimings(timingTexts),
    },
  };
}

async function readRecorded(): Promise<CodeHealthHistory | null> {
  return existsSync(outputPath) ? loadCodeHealthHistory(outputPath) : null;
}

function canonicalContent(history: CodeHealthHistory): string {
  return formatCodeHealthHistory(
    parseCodeHealthHistory(formatCodeHealthHistory(history)),
  );
}

/**
 * Validates against the closed schema and writes canonical JSON atomically so
 * an interrupted run, key-order drift, or invalid label never corrupts the
 * committed data file.
 */
async function saveHistory(history: CodeHealthHistory): Promise<void> {
  const canonical = canonicalContent(history);
  await mkdir(dirname(outputPath), { recursive: true });
  const tempPath = `${outputPath}.${process.pid}.tmp`;
  try {
    await writeFile(tempPath, canonical, "utf8");
    await rename(tempPath, outputPath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

function sameHistoryContent(
  left: CodeHealthHistory | null,
  right: CodeHealthHistory,
): boolean {
  if (!left) return false;
  return (
    canonicalContent({ ...left, generatedAt: right.generatedAt }) ===
    canonicalContent(right)
  );
}

function collectDailyReadings(
  targets: readonly DayCommitTarget[],
  recorded: CodeHealthHistory | null,
  reuseRecorded: boolean,
  ref: string,
): { readonly days: CodeHealthDay[]; readonly measured: number } {
  const { keep, pending } = planCodeHealthDays(
    targets,
    reuseRecorded ? (recorded?.days ?? []) : [],
  );
  console.log(
    `Code health: ${targets.length} commit days on ${ref} (${pending.length} to measure).`,
  );
  const measuredDays = pending.map((target) => measureDay(target));
  const days = [...keep, ...measuredDays].sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : 0,
  );
  return { days, measured: pending.length };
}

export async function collectCodeHealth(
  options: CollectCodeHealthOptions,
): Promise<void> {
  const targets = listDailyCommitTargets(repoRoot, options.ref);
  const recorded = await readRecorded();
  const plan = planCollectionRun(options, recorded?.sampling);
  const reuse = <T>(entries: readonly T[] | undefined): readonly T[] =>
    plan.reuseRecorded ? (entries ?? []) : [];
  const { days, measured } = collectDailyReadings(
    targets,
    recorded,
    plan.reuseRecorded,
    options.ref,
  );
  let analysis: readonly AnalysisSample[] = [...(recorded?.analysis ?? [])];
  let footprint: readonly FootprintSample[] = [...(recorded?.footprint ?? [])];
  let lastSaved: CodeHealthHistory | null = recorded;

  const checkpoint = async (): Promise<boolean> => {
    const next: CodeHealthHistory = {
      schemaVersion: CODE_HEALTH_SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      sampling: plan.sampling,
      days,
      analysis,
      footprint,
    };
    if (sameHistoryContent(lastSaved, next)) return false;
    await saveHistory(next);
    lastSaved = next;
    return true;
  };

  const runSeries = async <T extends { readonly revision: string }>(
    label: string,
    cadence: SampleCadence | null,
    existing: readonly T[] | undefined,
    measure: (checkout: SampleCheckout) => T,
    update: (samples: readonly T[]) => void,
  ): Promise<void> => {
    if (!cadence) return;
    const samples = await collectSamples({
      repoRoot,
      label,
      wanted: selectSampleTargets(targets, cadence),
      recorded: reuse(existing),
      measure,
      onSample: plan.checkpointEachSample
        ? async (partial) => {
            update(partial);
            await checkpoint();
          }
        : undefined,
    });
    update(samples);
    await checkpoint();
  };

  if (plan.checkpointEachSample && (measured > 0 || !recorded)) {
    await checkpoint();
  }
  await runSeries(
    "Code health analysis",
    plan.activeAnalysis,
    recorded?.analysis,
    measureAnalysis,
    (samples) => {
      analysis = samples;
    },
  );
  await runSeries(
    "Client footprint",
    plan.activeFootprint,
    recorded?.footprint,
    measureFootprint,
    (samples) => {
      footprint = samples;
    },
  );

  const wrote = (await checkpoint()) || lastSaved !== recorded;
  console.log(
    wrote
      ? `Wrote ${days.length} days, ${analysis.length} analysis and ${footprint.length} footprint samples to ${outputPath}.`
      : `No changes (${days.length} days, ${analysis.length} analysis and ${footprint.length} footprint samples).`,
  );
}

if (import.meta.main) {
  await collectCodeHealth(parseCollectCodeHealthArgs(process.argv.slice(2)));
}
