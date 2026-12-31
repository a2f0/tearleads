/**
 * Fail-closed public allowlisted `/data/*.json` exporter and `data/index.json`
 * manifest builder for metrics.tearleads.com. Every exported object is built
 * from explicit allowlist mappers (`staticExportMappers.ts`) and checked
 * against forbidden key/value leak guards before serialization.
 */

import type { UnifiedMilestone } from "./milestones";
import type {
  NightlyProbesHistory,
  NightlyWasmArtifactSize,
} from "./probes/nightlyProbesTypes";
import {
  type MetricsDatasets,
  pickAllowed,
  projectApiSurfaceExport,
  projectCiTimingsExport,
  projectCodebaseExport,
  projectCodeHealthExport,
  projectDeliveryExport,
  projectEngineWorkerExport,
  projectEpochsExport,
  projectFormalExport,
  projectMilestonesExport,
  projectReviewsExport,
  projectRustCoreExport,
} from "./staticExportMappers";
import type { DeployEnvironment } from "./web";

export const STATIC_EXPORT_SCHEMA_VERSION = 1 as const;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "secret",
  "secrets",
  "token",
  "apiKey",
  "apikey",
  "password",
  "privateKey",
  "authorization",
  "email",
  "userEmail",
  "machineId",
  "machine_id",
  "hostname",
  "hostName",
  "branch",
  "branchName",
  "localPath",
  "filePath",
  "cwd",
  "rawSnapshot",
  "env",
]);

const FORBIDDEN_VALUE_PATTERNS: readonly {
  readonly label: string;
  readonly pattern: RegExp;
}[] = [
  {
    label: "local filesystem path",
    pattern: /(?:^|[\s"'])(?:\/Users\/|\/home\/|[A-Za-z]:\\)/,
  },
  {
    label: "email address",
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  },
  {
    label: "secret token prefix",
    pattern:
      /\b(?:ghp_|gho_|ghu_|ghs_|github_pat_|sk-[A-Za-z0-9]{16}|xoxb-|AKIA[0-9A-Z]{16})/,
  },
  {
    label: "private key block",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  },
];

function assertSafeStringValue(value: string, path: string): void {
  for (const rule of FORBIDDEN_VALUE_PATTERNS) {
    if (rule.pattern.test(value)) {
      throw new Error(
        `Blocked public export at ${path}: matched ${rule.label}`,
      );
    }
  }
}

/** Recursively reject forbidden keys or leaked local/secret string values. */
export function assertPublicExportSafe(value: unknown, path: string): void {
  if (typeof value === "string") {
    assertSafeStringValue(value, path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      assertPublicExportSafe(item, `${path}[${index}]`);
    });
    return;
  }
  if (typeof value !== "object" || value === null) return;
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(
        `Blocked public export at ${path}.${key}: forbidden key '${key}'`,
      );
    }
    assertPublicExportSafe(entry, `${path}.${key}`);
  }
}

export interface StaticDatasetManifestEntry {
  readonly id: string;
  readonly path: string;
  readonly generatedAt: string;
  readonly recordCount: number;
}

export interface StaticExportInput extends MetricsDatasets {
  readonly environment: DeployEnvironment;
  readonly generatedAt: string;
  readonly milestones: readonly UnifiedMilestone[];
}

type ExportTuple = readonly [
  id: string,
  generatedAt: string,
  recordCount: number,
  payload: unknown,
];

function projectWasmArtifact(artifact: NightlyWasmArtifactSize | null) {
  if (!artifact) return null;
  return {
    ...pickAllowed(artifact, ["rawBytes", "gzipBytes"]),
    topCrates: artifact.topCrates.map((crate) =>
      pickAllowed(crate, ["crate", "bytes"]),
    ),
  };
}

function projectNightlyProbesExport(history: NightlyProbesHistory) {
  return {
    ...pickAllowed(history, ["schemaVersion", "generatedAt", "repo"]),
    hardware: pickAllowed(history.hardware, ["platform", "arch", "cpuModel"]),
    runs: history.runs.map((run) => ({
      ...pickAllowed(run, ["date", "recordedAt", "revision", "status"]),
      wasmSize: {
        status: run.wasmSize.status,
        crypto: projectWasmArtifact(run.wasmSize.crypto),
        engine: projectWasmArtifact(run.wasmSize.engine),
      },
      engineWorker: {
        status: run.engineWorker.status,
        bundleGzipBytes: run.engineWorker.bundleGzipBytes,
        browsers: run.engineWorker.browsers.map((browser) =>
          pickAllowed(browser, [
            "browser",
            "coldOpenMigrateMs",
            "warmFtsMs",
            "warmCrdtMs",
            "warmPkMs",
            "writeTxMs",
            "wasmMemoryBytes",
            "jsHeapBytes",
          ]),
        ),
      },
      liveSites: {
        status: run.liveSites.status,
        sites: run.liveSites.sites.map((site) =>
          pickAllowed(site, [
            "url",
            "readyMedianMs",
            "readyMinMs",
            "readyMaxMs",
            "requests",
            "transferredBytes",
            "networkDoneMs",
            "runs",
          ]),
        ),
      },
      inventory: pickAllowed(run.inventory, [
        "status",
        "postgresTables",
        "postgresIndexes",
        "sqliteTables",
        "openApiOperations",
        "canaryBudgetsPassing",
        "canaryBudgetViolations",
      ]),
      canaries: pickAllowed(run.canaries, [
        "status",
        "passedPhases",
        "failedPhases",
        "totalRequests",
        "totalRequestBytes",
        "totalResponseBytes",
        "totalStatements",
        "totalWallMs",
      ]),
    })),
  };
}

function collectOptionalExports(input: StaticExportInput): ExportTuple[] {
  const list: ExportTuple[] = [];
  if (input.codeHealth) {
    list.push([
      "code-health",
      input.codeHealth.generatedAt,
      input.codeHealth.days.length,
      projectCodeHealthExport(input.codeHealth),
    ]);
  }
  if (input.formal) {
    list.push([
      "formal",
      input.formal.generatedAt,
      input.formal.days.length,
      projectFormalExport(input.formal),
    ]);
  }
  if (input.engineWorker) {
    list.push([
      "engine-worker",
      input.engineWorker.updatedAt,
      input.engineWorker.checkpoints.length,
      projectEngineWorkerExport(input.engineWorker),
    ]);
  }
  if (input.reviews) {
    list.push([
      "reviews",
      input.reviews.generatedAt,
      input.reviews.totals.runs,
      projectReviewsExport(input.reviews),
    ]);
  }
  if (input.ciTimings) {
    list.push([
      "ci-timings",
      input.ciTimings.generatedAt,
      input.ciTimings.workflows.length,
      projectCiTimingsExport(input.ciTimings),
    ]);
  }
  if (input.delivery) {
    list.push([
      "delivery",
      input.delivery.generatedAt,
      input.delivery.totals.mergedPrs,
      projectDeliveryExport(input.delivery),
    ]);
  }
  if (input.nightlyProbes) {
    list.push([
      "nightly-probes",
      input.nightlyProbes.generatedAt,
      input.nightlyProbes.runs.length,
      projectNightlyProbesExport(input.nightlyProbes),
    ]);
  }
  return list;
}

function collectExportTuples(input: StaticExportInput): ExportTuple[] {
  return [
    [
      "epochs",
      input.epochs.latestRecordedAt,
      input.epochs.checkpoints.length,
      projectEpochsExport(input.epochs, STATIC_EXPORT_SCHEMA_VERSION),
    ],
    [
      "codebase",
      input.codebase.generatedAt,
      input.codebase.days.length,
      projectCodebaseExport(input.codebase),
    ],
    [
      "api-surface",
      input.apiSurface.generatedAt,
      input.apiSurface.days.length,
      projectApiSurfaceExport(input.apiSurface),
    ],
    [
      "rust-core",
      input.rustCore.updatedAt,
      input.rustCore.runs.length,
      projectRustCoreExport(input.rustCore),
    ],
    [
      "milestones",
      input.generatedAt,
      input.milestones.length,
      projectMilestonesExport(
        input.milestones,
        input.generatedAt,
        STATIC_EXPORT_SCHEMA_VERSION,
      ),
    ],
    ...collectOptionalExports(input),
  ];
}

/**
 * Build `/data/*.json` and `/data/index.json` for every active dataset in this
 * build, failing closed if any forbidden field or leak pattern is detected.
 */
export function buildStaticDataExports(
  input: StaticExportInput,
): ReadonlyMap<string, string> {
  const files = new Map<string, string>();
  const manifestEntries: StaticDatasetManifestEntry[] = [];

  for (const [id, generatedAt, recordCount, payload] of collectExportTuples(
    input,
  )) {
    const relativePath = `data/${id}.json`;
    assertPublicExportSafe(payload, relativePath);
    files.set(relativePath, `${JSON.stringify(payload, null, 2)}\n`);
    manifestEntries.push({
      id,
      path: `/${relativePath}`,
      generatedAt,
      recordCount,
    });
  }

  const indexPayload = {
    schemaVersion: STATIC_EXPORT_SCHEMA_VERSION,
    generatedAt: input.generatedAt,
    environment: input.environment ?? "development",
    datasets: manifestEntries,
  };
  assertPublicExportSafe(indexPayload, "data/index.json");
  files.set("data/index.json", `${JSON.stringify(indexPayload, null, 2)}\n`);
  return files;
}
