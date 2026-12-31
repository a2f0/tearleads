/**
 * Types for the Code Health history (`packages/metrics/data/codeHealth.json`):
 * daily static readings of committed baselines, schema files, and test
 * inventories, plus sampled readings that need a command (and, for the client
 * footprint, a build) run against a checked-out commit. Readings made only of
 * counts are typed from their key lists, which the closed-schema reader also
 * uses, so each key set is written once.
 */

export const CODE_HEALTH_SCHEMA_VERSION = 1 as const;

export type Counts<K extends string> = { readonly [P in K]: number };
export type NullableCounts<K extends string> = {
  readonly [P in K]: number | null;
};

/** How often each series is measured; recorded in the data file. */
export type SampleCadence = "weekly" | "monthly";

export interface CodeHealthSampling {
  readonly days: "daily";
  readonly analysis: SampleCadence;
  readonly footprint: SampleCadence;
}

export interface DirectoryLines {
  readonly directory: string;
  readonly lines: number;
}

/** `scripts/checks/duplicationBaseline.json`: the duplication ratchet. */
export interface DuplicationReading {
  readonly threshold: number;
  readonly directories: number;
  readonly totalLines: number;
  readonly top: readonly DirectoryLines[];
}

/** `scripts/checks/sourceShapeBaseline.json`: approved exceptions. */
export const SOURCE_SHAPE_KEYS = [
  "overLimitFiles",
  "suppressionFiles",
  "suppressions",
  "approvedBarrels",
  "approvedStarExports",
] as const;
export type SourceShapeReading = Counts<(typeof SOURCE_SHAPE_KEYS)[number]>;

/** Schema and contract surface; `null` before a source existed. */
export const SCHEMA_KEYS = [
  "postgresTables",
  "postgresIndexes",
  "postgresMigrations",
  "sqliteTables",
  "sqliteMigrations",
  "openApiOperations",
  "openApiSchemas",
  "openApiResponseFields",
] as const;
export type SchemaReading = NullableCounts<(typeof SCHEMA_KEYS)[number]>;

/** Committed `test-timings.json` tables, combined across packages. */
export const TIMING_KEYS = [
  "files",
  "totalMs",
  "p95FileMs",
  "slowestFileMs",
] as const;
export type TestTimingsReading = Counts<(typeof TIMING_KEYS)[number]>;

export const TEST_COUNT_KEYS = [
  "bunTestFiles",
  "bunTestCases",
  "rustTests",
  "playwrightSpecs",
  "playwrightTests",
] as const;
export type TestScaleReading = Counts<(typeof TEST_COUNT_KEYS)[number]> & {
  readonly timings: TestTimingsReading | null;
};

export interface CodeHealthDay {
  readonly date: string;
  readonly revision: string;
  readonly duplication: DuplicationReading | null;
  readonly sourceShape: SourceShapeReading | null;
  readonly schema: SchemaReading;
  readonly tests: TestScaleReading;
}

/** `agent-tool deslop --include-tests --by-dir --json` lead counts. */
export const DESLOP_KEYS = [
  "scannedFiles",
  "leadFiles",
  "duplicateBlocks",
  "parametricClones",
  "duplicateLines",
  "parametricLines",
  "longFunctions",
  "oversizedFiles",
  "suppressionClusters",
  "microFiles",
] as const;
export type DeslopReading = Counts<(typeof DESLOP_KEYS)[number]>;

/** `agent-tool state-machines --json` lead counts. */
export const STATE_MACHINE_KEYS = [
  "scannedFiles",
  "leadFiles",
  "flagSignals",
  "statusSignals",
] as const;
export type StateMachineReading = Counts<(typeof STATE_MACHINE_KEYS)[number]>;

export interface PackageCount {
  readonly package: string;
  readonly count: number;
}

/** `bun run report:dependencies:json` workspace topology. */
export const DEPENDENCY_COUNT_KEYS = [
  "modules",
  "dependencies",
  "packages",
  "crossPackageEdges",
  "violations",
] as const;
export type DependencyReading = Counts<
  (typeof DEPENDENCY_COUNT_KEYS)[number]
> & {
  readonly subsystems: number | null;
  readonly maxFanIn: PackageCount | null;
  readonly maxFanOut: PackageCount | null;
};

export interface AnalysisSample {
  readonly date: string;
  readonly revision: string;
  readonly deslop: DeslopReading | null;
  readonly stateMachines: StateMachineReading | null;
  readonly dependencies: DependencyReading | null;
}

export const BYTE_SIZE_KEYS = ["raw", "gzip"] as const;
export type ByteSize = Counts<(typeof BYTE_SIZE_KEYS)[number]>;

/** Built client assets; `null` when the commit has no such asset or failed to build. */
export const ASSET_KEYS = [
  "coreWasm",
  "engineWasm",
  "sqliteWasm",
  "webJs",
  "webCss",
] as const;
export type FootprintSample = {
  readonly date: string;
  readonly revision: string;
} & { readonly [P in (typeof ASSET_KEYS)[number]]: ByteSize | null };

export interface CodeHealthHistory {
  readonly schemaVersion: typeof CODE_HEALTH_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly sampling: CodeHealthSampling;
  readonly days: readonly CodeHealthDay[];
  readonly analysis: readonly AnalysisSample[];
  readonly footprint: readonly FootprintSample[];
}
