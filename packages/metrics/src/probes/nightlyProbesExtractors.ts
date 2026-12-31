/**
 * Pure payload extractors converting raw JSON output from `perf:wasm-size`,
 * `perf:engine-worker`, `agent-tool perf measure`, `perf:inventory`, and
 * `perf:canaries` into the closed nightly-probes v1 schema shapes.
 */

import { isRecord } from "../reviews/reviewsFields";
import { sanitizeCrateName } from "./nightlyProbesCollectorLogic";
import {
  NIGHTLY_BROWSERS,
  type NightlyBrowserName,
  type NightlyCanariesProbe,
  type NightlyEngineWorkerBrowser,
  type NightlyEngineWorkerProbe,
  type NightlyInventoryProbe,
  type NightlyLiveSiteResult,
  type NightlyLiveSiteUrl,
  type NightlyProbeStatus,
  type NightlyWasmArtifactSize,
  type NightlyWasmCrateSize,
} from "./nightlyProbesTypes";

const MAX_TOP_CRATES = 8;

function prop(obj: Record<string, unknown> | null, key: string): unknown {
  return obj === null ? undefined : obj[key];
}

function recordProp(
  obj: Record<string, unknown> | null,
  key: string,
): Record<string, unknown> | null {
  const val = prop(obj, key);
  return isRecord(val) ? val : null;
}

function nonNegIntOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : null;
}

function nonNegNumOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value * 1000) / 1000
    : null;
}

export function extractWasmArtifactSize(raw: unknown): NightlyWasmArtifactSize {
  if (!isRecord(raw)) throw new Error("Expected WASM size JSON object");
  const report = recordProp(raw, "report") ?? raw;
  const stripped = recordProp(raw, "stripped");
  const rawBytes = nonNegIntOrNull(
    prop(stripped, "rawBytes") ?? prop(report, "rawBytes"),
  );
  const gzipBytes = nonNegIntOrNull(
    prop(stripped, "gzipBytes") ?? prop(report, "gzipBytes"),
  );
  if (rawBytes === null || gzipBytes === null) {
    throw new Error("WASM size JSON missing rawBytes/gzipBytes");
  }
  const rawGroups = prop(report, "crateGroups");
  const crateGroups = Array.isArray(rawGroups) ? rawGroups : [];
  const merged = new Map<string, number>();
  for (const entry of crateGroups) {
    if (!isRecord(entry)) continue;
    const crateGroup = prop(entry, "crateGroup");
    const bytes = nonNegIntOrNull(prop(entry, "bytes"));
    if (typeof crateGroup !== "string" || bytes === null) continue;
    const name = sanitizeCrateName(crateGroup);
    merged.set(name, (merged.get(name) ?? 0) + bytes);
  }
  const topCrates: NightlyWasmCrateSize[] = [...merged.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, MAX_TOP_CRATES)
    .map(([crate, bytes]) => ({ crate, bytes }));
  return { rawBytes, gzipBytes, topCrates };
}

function readMedianMs(
  container: Record<string, unknown> | null,
  key: string,
): number | null {
  const metric = recordProp(container, key);
  return nonNegNumOrNull(prop(metric, "medianMs"));
}

function extractEngineWorkerBrowser(
  raw: unknown,
): NightlyEngineWorkerBrowser | null {
  if (!isRecord(raw)) return null;
  const browserVal = prop(raw, "browser");
  const browser = NIGHTLY_BROWSERS.find((item) => item === browserVal);
  if (!browser) return null;
  const engine = recordProp(raw, "engineWorker");
  const coldInit = recordProp(engine, "coldInit");
  const queries = recordProp(engine, "queries");
  const txs = recordProp(engine, "transactions");
  const memory = recordProp(engine, "memory");
  return {
    browser,
    coldOpenMigrateMs: readMedianMs(coldInit, "total"),
    warmFtsMs: readMedianMs(queries, "searchDocuments"),
    warmCrdtMs: readMedianMs(queries, "readDocument"),
    warmPkMs: readMedianMs(queries, "indexedLookup"),
    writeTxMs: readMedianMs(txs, "saveDocumentTx"),
    wasmMemoryBytes: nonNegIntOrNull(
      prop(memory, "workerWasmLinearMemoryBytes"),
    ),
    jsHeapBytes:
      nonNegIntOrNull(prop(memory, "cdpWorkerJsHeapUsedBytes")) ??
      nonNegIntOrNull(prop(memory, "cdpPageJsHeapUsedBytes")) ??
      nonNegIntOrNull(prop(memory, "pageJsHeapUsedBytes")),
  };
}

export function extractEngineWorkerProbe(
  raw: unknown,
  expectedBrowsers: readonly NightlyBrowserName[] = NIGHTLY_BROWSERS,
): NightlyEngineWorkerProbe {
  if (!isRecord(raw)) {
    throw new Error("Expected engine-worker benchmark JSON object");
  }
  const sizes = recordProp(raw, "bundleSizes");
  const totals = recordProp(sizes, "totals");
  const stack = recordProp(totals, "engineWorkerBundle");
  const bundleGzipBytes = nonNegIntOrNull(prop(stack, "gzipBytes"));
  const rawBrowsersVal = prop(raw, "browsers");
  const rawBrowsers = Array.isArray(rawBrowsersVal) ? rawBrowsersVal : [];
  const byBrowser = new Map<NightlyBrowserName, NightlyEngineWorkerBrowser>();
  for (const entry of rawBrowsers) {
    const parsed = extractEngineWorkerBrowser(entry);
    if (parsed) byBrowser.set(parsed.browser, parsed);
  }
  const browsers = expectedBrowsers
    .map((name) => byBrowser.get(name))
    .filter(
      (entry): entry is NightlyEngineWorkerBrowser => entry !== undefined,
    );
  const status: NightlyProbeStatus =
    browsers.length === expectedBrowsers.length && browsers.length > 0
      ? "ok"
      : "failed";
  return { status, bundleGzipBytes, browsers };
}

export function mergeEngineWorkerBatches(
  batches: readonly (NightlyEngineWorkerProbe | null)[],
  expectedBrowsers: readonly NightlyBrowserName[] = NIGHTLY_BROWSERS,
): NightlyEngineWorkerProbe {
  let bundleGzipBytes: number | null = null;
  const byBrowser = new Map<NightlyBrowserName, NightlyEngineWorkerBrowser>();
  for (const batch of batches) {
    if (!batch) continue;
    if (bundleGzipBytes === null && batch.bundleGzipBytes !== null) {
      bundleGzipBytes = batch.bundleGzipBytes;
    }
    for (const entry of batch.browsers) {
      byBrowser.set(entry.browser, entry);
    }
  }
  const browsers = expectedBrowsers
    .map((name) => byBrowser.get(name))
    .filter(
      (entry): entry is NightlyEngineWorkerBrowser => entry !== undefined,
    );
  return {
    status:
      browsers.length === expectedBrowsers.length && browsers.length > 0
        ? "ok"
        : "failed",
    bundleGzipBytes,
    browsers,
  };
}

export function extractLiveSiteResult(
  url: NightlyLiveSiteUrl,
  raw: unknown,
): NightlyLiveSiteResult {
  const root = isRecord(raw) ? raw : null;
  const readyMs = recordProp(root, "readyMs");
  if (!root || !readyMs) {
    throw new Error(`Malformed perf measure JSON for ${url}`);
  }
  const readyMedianMs = nonNegNumOrNull(prop(readyMs, "median"));
  if (readyMedianMs === null) {
    throw new Error(`Missing readyMs.median in perf measure JSON for ${url}`);
  }
  return {
    url,
    readyMedianMs,
    readyMinMs: nonNegNumOrNull(prop(readyMs, "min")),
    readyMaxMs: nonNegNumOrNull(prop(readyMs, "max")),
    requests: nonNegIntOrNull(prop(root, "requests")),
    transferredBytes: nonNegIntOrNull(prop(root, "transferredBytes")),
    networkDoneMs: nonNegNumOrNull(prop(root, "networkDoneMs")),
    runs: nonNegIntOrNull(prop(readyMs, "runs")),
  };
}

export function emptyLiveSiteResult(
  url: NightlyLiveSiteUrl,
): NightlyLiveSiteResult {
  return {
    url,
    readyMedianMs: null,
    readyMinMs: null,
    readyMaxMs: null,
    requests: null,
    transferredBytes: null,
    networkDoneMs: null,
    runs: null,
  };
}

function exceededBudget(measured: unknown, ceiling: unknown): boolean {
  return (
    typeof measured === "number" &&
    typeof ceiling === "number" &&
    measured > ceiling
  );
}

function isPhaseBudgetViolated(phase: unknown): boolean {
  const phaseObj = isRecord(phase) ? phase : null;
  const budget = recordProp(phaseObj, "budget");
  if (!budget) return false;
  const mBytes = recordProp(budget, "measuredBodyBytes");
  const cBytes = recordProp(budget, "ceilingBodyBytes");
  return (
    exceededBudget(
      prop(budget, "measuredTotal"),
      prop(budget, "ceilingTotal"),
    ) ||
    exceededBudget(prop(mBytes, "request"), prop(cBytes, "request")) ||
    exceededBudget(prop(mBytes, "response"), prop(cBytes, "response"))
  );
}

function extractRunPhases(run: unknown): readonly unknown[] {
  const rawPhases = isRecord(run) ? prop(run, "phases") : null;
  return Array.isArray(rawPhases) ? rawPhases : [];
}

function countCanaryReportBudgetViolations(rawCanaryReport: unknown): {
  readonly checked: number;
  readonly violations: number;
  readonly passing: boolean;
} {
  if (!isRecord(rawCanaryReport)) {
    return { checked: 0, violations: 0, passing: false };
  }
  const rawRuns = prop(rawCanaryReport, "runs");
  const runs = Array.isArray(rawRuns) ? rawRuns : [];
  const phases = runs.flatMap(extractRunPhases);
  const budgeted = phases.filter(
    (phase) => isRecord(phase) && recordProp(phase, "budget") !== null,
  );
  const violations = budgeted.filter(isPhaseBudgetViolated).length;
  return {
    checked: budgeted.length,
    violations,
    passing: violations === 0,
  };
}

export function extractInventoryProbe(
  raw: unknown,
  rawCanaryReport?: unknown,
): NightlyInventoryProbe {
  if (!isRecord(raw)) throw new Error("Expected perf:inventory JSON object");
  const postgres = recordProp(raw, "postgres");
  const sqlite = recordProp(raw, "sqlite");
  const openapi = recordProp(raw, "openapi");
  const canaries = recordProp(raw, "canaries");

  let canaryBudgetsPassing: boolean | null = null;
  let canaryBudgetViolations: number | null = null;
  if (rawCanaryReport !== undefined) {
    const evaluated = countCanaryReportBudgetViolations(rawCanaryReport);
    if (
      evaluated.checked > 0 ||
      (isRecord(rawCanaryReport) &&
        prop(rawCanaryReport, "status") === "complete")
    ) {
      canaryBudgetViolations = evaluated.violations;
      canaryBudgetsPassing = evaluated.passing;
    }
  } else if (typeof prop(canaries, "driftSource") === "string") {
    const rawDrifts = prop(canaries, "ceilingDrift");
    const drifts = Array.isArray(rawDrifts) ? rawDrifts : [];
    const negativeHeadroom = drifts.filter((entry) => {
      const headroom = isRecord(entry) ? prop(entry, "headroom") : null;
      return typeof headroom === "number" && headroom < 0;
    }).length;
    canaryBudgetViolations = negativeHeadroom;
    canaryBudgetsPassing = negativeHeadroom === 0;
  }
  const postgresTables = nonNegIntOrNull(prop(postgres, "tableCount"));
  const postgresIndexes = nonNegIntOrNull(prop(postgres, "indexCount"));
  const sqliteTables = nonNegIntOrNull(prop(sqlite, "totalTableCount"));
  const openApiOperations = nonNegIntOrNull(prop(openapi, "operationCount"));
  const hasAnyCount =
    postgresTables !== null ||
    postgresIndexes !== null ||
    sqliteTables !== null ||
    openApiOperations !== null;
  return {
    status: hasAnyCount ? "ok" : "failed",
    postgresTables,
    postgresIndexes,
    sqliteTables,
    openApiOperations,
    canaryBudgetsPassing,
    canaryBudgetViolations,
  };
}

function rangeMax(value: unknown): number | null {
  return isRecord(value) ? nonNegIntOrNull(prop(value, "max")) : null;
}

function tallyCanaryRuns(runs: readonly unknown[]) {
  let passedPhases = 0;
  let failedPhases = 0;
  let totalWallMs = 0;
  for (const run of runs) {
    if (!isRecord(run)) continue;
    totalWallMs += nonNegIntOrNull(prop(run, "wallMs")) ?? 0;
    const rawPhases = prop(run, "phases");
    const phases = Array.isArray(rawPhases) ? rawPhases : [];
    if (prop(run, "status") === "passed") {
      passedPhases += phases.length;
    } else {
      const testsObj = recordProp(run, "tests");
      const rawFail = prop(testsObj, "fail");
      const failTests = typeof rawFail === "number" ? rawFail : 0;
      failedPhases += failTests > 0 ? failTests : 1;
    }
  }
  return { passedPhases, failedPhases, totalWallMs };
}

function sumCanarySummary(summary: readonly unknown[]) {
  let totalRequests = 0;
  let totalRequestBytes = 0;
  let totalResponseBytes = 0;
  let statementsAllCaptured = summary.length > 0;
  let totalStatements = 0;
  for (const phase of summary) {
    if (!isRecord(phase)) continue;
    totalRequests += rangeMax(prop(phase, "requests")) ?? 0;
    totalRequestBytes += rangeMax(prop(phase, "requestBytes")) ?? 0;
    totalResponseBytes += rangeMax(prop(phase, "responseBytes")) ?? 0;
    const st = rangeMax(prop(phase, "statements"));
    if (st === null) statementsAllCaptured = false;
    else totalStatements += st;
  }
  return {
    totalRequests,
    totalRequestBytes,
    totalResponseBytes,
    totalStatements: statementsAllCaptured ? totalStatements : null,
  };
}

const EMPTY_CANARY_SUMMARY = {
  totalRequests: null,
  totalRequestBytes: null,
  totalResponseBytes: null,
  totalStatements: null,
} as const;

export function extractCanariesProbe(raw: unknown): NightlyCanariesProbe {
  if (!isRecord(raw)) {
    throw new Error("Expected perf:canaries report JSON object");
  }
  const rawRuns = prop(raw, "runs");
  const rawSummary = prop(raw, "summary");
  const runTotals = tallyCanaryRuns(Array.isArray(rawRuns) ? rawRuns : []);
  const complete =
    prop(raw, "status") === "complete" && runTotals.failedPhases === 0;
  const summaryList = Array.isArray(rawSummary) ? rawSummary : [];
  const summaryTotals =
    complete && summaryList.length > 0
      ? sumCanarySummary(summaryList)
      : EMPTY_CANARY_SUMMARY;
  return {
    status: complete ? "ok" : "failed",
    ...runTotals,
    ...summaryTotals,
  };
}

export function emptyInventoryProbe(
  status: NightlyProbeStatus,
): NightlyInventoryProbe {
  return {
    status,
    postgresTables: null,
    postgresIndexes: null,
    sqliteTables: null,
    openApiOperations: null,
    canaryBudgetsPassing: null,
    canaryBudgetViolations: null,
  };
}

export function emptyCanariesProbe(
  status: NightlyProbeStatus,
): NightlyCanariesProbe {
  return {
    status,
    passedPhases: null,
    failedPhases: null,
    totalRequests: null,
    totalRequestBytes: null,
    totalResponseBytes: null,
    totalStatements: null,
    totalWallMs: null,
  };
}
