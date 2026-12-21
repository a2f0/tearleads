/**
 * Closed-schema types and exact key allowlists for the external nightly
 * fixed-hardware performance and drift probes history (`NIGHTLY_PROBES_PATH`,
 * `matrix-artifacts/tearleads/nightly-probes.json`).
 */

export const NIGHTLY_PROBES_SCHEMA_VERSION = 1 as const;

export const NIGHTLY_RUN_STATUSES = ["ok", "partial", "failed"] as const;
export type NightlyRunStatus = (typeof NIGHTLY_RUN_STATUSES)[number];

export const NIGHTLY_PROBE_STATUSES = ["ok", "failed", "skipped"] as const;
export type NightlyProbeStatus = (typeof NIGHTLY_PROBE_STATUSES)[number];

export const NIGHTLY_PROBE_NAMES = [
  "wasmSize",
  "engineWorker",
  "liveSites",
  "inventory",
  "canaries",
] as const;
export type NightlyProbeName = (typeof NIGHTLY_PROBE_NAMES)[number];

export const NIGHTLY_BROWSERS = ["chromium", "firefox", "webkit"] as const;
export type NightlyBrowserName = (typeof NIGHTLY_BROWSERS)[number];

export const NIGHTLY_LIVE_SITE_URLS = [
  "https://tearleads.com",
  "https://app.tearleads.com",
] as const;
export type NightlyLiveSiteUrl = (typeof NIGHTLY_LIVE_SITE_URLS)[number];

export interface NightlyHardwareInfo {
  readonly platform: string;
  readonly arch: string;
  readonly cpuModel: string | null;
}

export interface NightlyWasmCrateSize {
  readonly crate: string;
  readonly bytes: number;
}

export interface NightlyWasmArtifactSize {
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly topCrates: readonly NightlyWasmCrateSize[];
}

export interface NightlyWasmSizeProbe {
  readonly status: NightlyProbeStatus;
  readonly crypto: NightlyWasmArtifactSize | null;
  readonly engine: NightlyWasmArtifactSize | null;
}

type NullableMetrics<K extends string> = Readonly<Record<K, number | null>>;

export type NightlyEngineWorkerBrowser = {
  readonly browser: NightlyBrowserName;
} & NullableMetrics<
  | "coldOpenMigrateMs"
  | "warmFtsMs"
  | "warmCrdtMs"
  | "warmPkMs"
  | "writeTxMs"
  | "wasmMemoryBytes"
  | "jsHeapBytes"
>;

export interface NightlyEngineWorkerProbe {
  readonly status: NightlyProbeStatus;
  readonly bundleGzipBytes: number | null;
  readonly browsers: readonly NightlyEngineWorkerBrowser[];
}

export type NightlyLiveSiteResult = {
  readonly url: NightlyLiveSiteUrl;
} & NullableMetrics<
  | "readyMedianMs"
  | "readyMinMs"
  | "readyMaxMs"
  | "requests"
  | "transferredBytes"
  | "networkDoneMs"
  | "runs"
>;

export interface NightlyLiveSitesProbe {
  readonly status: NightlyProbeStatus;
  readonly sites: readonly NightlyLiveSiteResult[];
}

export type NightlyInventoryProbe = {
  readonly status: NightlyProbeStatus;
  readonly canaryBudgetsPassing: boolean | null;
} & NullableMetrics<
  | "postgresTables"
  | "postgresIndexes"
  | "sqliteTables"
  | "openApiOperations"
  | "canaryBudgetViolations"
>;

export type NightlyCanariesProbe = {
  readonly status: NightlyProbeStatus;
} & NullableMetrics<
  | "passedPhases"
  | "failedPhases"
  | "totalRequests"
  | "totalRequestBytes"
  | "totalResponseBytes"
  | "totalStatements"
  | "totalWallMs"
>;

export interface NightlyProbeRun {
  readonly date: string;
  readonly recordedAt: string;
  readonly revision: string;
  readonly status: NightlyRunStatus;
  readonly wasmSize: NightlyWasmSizeProbe;
  readonly engineWorker: NightlyEngineWorkerProbe;
  readonly liveSites: NightlyLiveSitesProbe;
  readonly inventory: NightlyInventoryProbe;
  readonly canaries: NightlyCanariesProbe;
}

export interface NightlyProbesHistory {
  readonly schemaVersion: typeof NIGHTLY_PROBES_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly repo: string;
  readonly hardware: NightlyHardwareInfo;
  readonly runs: readonly NightlyProbeRun[];
}

export type NightlyRegressionSeverity = "alert" | "warn";

export interface NightlyProbeRegression {
  readonly probe: NightlyProbeName;
  readonly metric: string;
  readonly label: string;
  readonly severity: NightlyRegressionSeverity;
  readonly previous: number | null;
  readonly current: number;
  readonly delta: number | null;
  readonly deltaPct: number | null;
  readonly unit: "bytes" | "ms" | "count";
  readonly previousDate: string | null;
  readonly currentDate: string;
  readonly detail: string;
}

export const NIGHTLY_PROBES_ROOT_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "generatedAt",
  "repo",
  "hardware",
  "runs",
]);

export const NIGHTLY_HARDWARE_KEYS: ReadonlySet<string> = new Set([
  "platform",
  "arch",
  "cpuModel",
]);

export const NIGHTLY_RUN_KEYS: ReadonlySet<string> = new Set([
  "date",
  "recordedAt",
  "revision",
  "status",
  "wasmSize",
  "engineWorker",
  "liveSites",
  "inventory",
  "canaries",
]);

export const NIGHTLY_WASM_PROBE_KEYS: ReadonlySet<string> = new Set([
  "status",
  "crypto",
  "engine",
]);

export const NIGHTLY_WASM_ARTIFACT_KEYS: ReadonlySet<string> = new Set([
  "rawBytes",
  "gzipBytes",
  "topCrates",
]);

export const NIGHTLY_WASM_CRATE_KEYS: ReadonlySet<string> = new Set([
  "crate",
  "bytes",
]);

export const NIGHTLY_ENGINE_WORKER_PROBE_KEYS: ReadonlySet<string> = new Set([
  "status",
  "bundleGzipBytes",
  "browsers",
]);

export const NIGHTLY_ENGINE_WORKER_BROWSER_KEYS: ReadonlySet<string> = new Set([
  "browser",
  "coldOpenMigrateMs",
  "warmFtsMs",
  "warmCrdtMs",
  "warmPkMs",
  "writeTxMs",
  "wasmMemoryBytes",
  "jsHeapBytes",
]);

export const NIGHTLY_LIVE_SITES_PROBE_KEYS: ReadonlySet<string> = new Set([
  "status",
  "sites",
]);

export const NIGHTLY_LIVE_SITE_KEYS: ReadonlySet<string> = new Set([
  "url",
  "readyMedianMs",
  "readyMinMs",
  "readyMaxMs",
  "requests",
  "transferredBytes",
  "networkDoneMs",
  "runs",
]);

export const NIGHTLY_INVENTORY_PROBE_KEYS: ReadonlySet<string> = new Set([
  "status",
  "postgresTables",
  "postgresIndexes",
  "sqliteTables",
  "openApiOperations",
  "canaryBudgetsPassing",
  "canaryBudgetViolations",
]);

export const NIGHTLY_CANARIES_PROBE_KEYS: ReadonlySet<string> = new Set([
  "status",
  "passedPhases",
  "failedPhases",
  "totalRequests",
  "totalRequestBytes",
  "totalResponseBytes",
  "totalStatements",
  "totalWallMs",
]);
