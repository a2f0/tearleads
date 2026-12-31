/**
 * Closed-schema loader and freshness validator for the external nightly
 * fixed-hardware probes history (`NIGHTLY_PROBES_PATH`), with named re-exports
 * of the step-regression detector.
 */

import { expectAllowedCiDeliveryRepo } from "../delivery/ciTimings";
import {
  createExternalJsonLoader,
  expectArray,
  expectEnum,
  expectExactObject,
  expectIso,
  expectNonNegInt,
  expectNullableNonNegInt,
  expectNullableNonNegNumber,
  isRealCalendarDate,
} from "../reviews/reviewsFields";
import { detectNightlyRegressions } from "./nightlyProbesRegressions";
import {
  NIGHTLY_BROWSERS,
  NIGHTLY_CANARIES_PROBE_KEYS,
  NIGHTLY_ENGINE_WORKER_BROWSER_KEYS,
  NIGHTLY_ENGINE_WORKER_PROBE_KEYS,
  NIGHTLY_HARDWARE_KEYS,
  NIGHTLY_INVENTORY_PROBE_KEYS,
  NIGHTLY_LIVE_SITE_KEYS,
  NIGHTLY_LIVE_SITE_URLS,
  NIGHTLY_LIVE_SITES_PROBE_KEYS,
  NIGHTLY_PROBE_STATUSES,
  NIGHTLY_PROBES_ROOT_KEYS,
  NIGHTLY_PROBES_SCHEMA_VERSION,
  NIGHTLY_RUN_KEYS,
  NIGHTLY_RUN_STATUSES,
  NIGHTLY_WASM_ARTIFACT_KEYS,
  NIGHTLY_WASM_CRATE_KEYS,
  NIGHTLY_WASM_PROBE_KEYS,
  type NightlyCanariesProbe,
  type NightlyEngineWorkerBrowser,
  type NightlyEngineWorkerProbe,
  type NightlyHardwareInfo,
  type NightlyInventoryProbe,
  type NightlyLiveSiteResult,
  type NightlyLiveSitesProbe,
  type NightlyProbeRun,
  type NightlyProbesHistory,
  type NightlyWasmArtifactSize,
  type NightlyWasmCrateSize,
  type NightlyWasmSizeProbe,
} from "./nightlyProbesTypes";

const SUBJECT = "nightly probes history";
const MAX_TOP_CRATES = 8;
const REVISION_PATTERN = /^[0-9a-f]{40}$/;
const TOKEN_PATTERN = /^[a-z0-9_-]{1,32}$/;
const CRATE_PATTERN = /^[A-Za-z0-9_.:()-]{1,80}$/;
const CPU_MODEL_PATTERN =
  /^(?!.*\S+@\S+)(?!.*[0-9a-f]{12})[A-Za-z0-9 _.,+()@-]{1,80}$/i;

function expectPattern(
  value: unknown,
  pattern: RegExp,
  label: string,
  description: string,
): string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new Error(`Invalid ${description} in ${label}`);
  }
  return value;
}

function expectNullableBool(value: unknown, label: string): boolean | null {
  if (value === null) return null;
  if (typeof value !== "boolean") {
    throw new Error(`Expected boolean or null for ${label}`);
  }
  return value;
}

function parseHardware(raw: unknown): NightlyHardwareInfo {
  const { platform, arch, cpuModel } = expectExactObject(
    raw,
    NIGHTLY_HARDWARE_KEYS,
    "hardware",
    SUBJECT,
  );
  return {
    platform: expectPattern(
      platform,
      TOKEN_PATTERN,
      "hardware.platform",
      "platform",
    ),
    arch: expectPattern(arch, TOKEN_PATTERN, "hardware.arch", "arch"),
    cpuModel:
      cpuModel === null
        ? null
        : expectPattern(
            cpuModel,
            CPU_MODEL_PATTERN,
            "hardware.cpuModel",
            "sanitized cpuModel",
          ),
  };
}

function parseWasmCrate(raw: unknown, label: string): NightlyWasmCrateSize {
  const { crate, bytes } = expectExactObject(
    raw,
    NIGHTLY_WASM_CRATE_KEYS,
    label,
    SUBJECT,
  );
  return {
    crate: expectPattern(crate, CRATE_PATTERN, `${label}.crate`, "crate name"),
    bytes: expectNonNegInt(bytes, `${label}.bytes`),
  };
}

function parseUniqueArray<T>(
  raw: unknown,
  label: string,
  kindLabel: string,
  parseItem: (item: unknown, itemLabel: string) => T,
  keyOf: (item: T) => string,
  maxLength?: number,
): T[] {
  const items = expectArray(raw, label);
  if (maxLength !== undefined && items.length > maxLength) {
    throw new Error(`Expected at most ${maxLength} entries in ${label}`);
  }
  const seen = new Set<string>();
  return items.map((item, idx) => {
    const entry = parseItem(item, `${label}[${idx}]`);
    const key = keyOf(entry);
    if (seen.has(key)) {
      throw new Error(`Duplicate ${kindLabel} '${key}' in ${label}`);
    }
    seen.add(key);
    return entry;
  });
}

function parseWasmArtifact(
  raw: unknown,
  label: string,
): NightlyWasmArtifactSize | null {
  if (raw === null) return null;
  const { rawBytes, gzipBytes, topCrates } = expectExactObject(
    raw,
    NIGHTLY_WASM_ARTIFACT_KEYS,
    label,
    SUBJECT,
  );
  return {
    rawBytes: expectNonNegInt(rawBytes, `${label}.rawBytes`),
    gzipBytes: expectNonNegInt(gzipBytes, `${label}.gzipBytes`),
    topCrates: parseUniqueArray(
      topCrates,
      `${label}.topCrates`,
      "crate",
      parseWasmCrate,
      (entry) => entry.crate,
      MAX_TOP_CRATES,
    ),
  };
}

function parseWasmSizeProbe(raw: unknown, label: string): NightlyWasmSizeProbe {
  const { status, crypto, engine } = expectExactObject(
    raw,
    NIGHTLY_WASM_PROBE_KEYS,
    label,
    SUBJECT,
  );
  return {
    status: expectEnum(status, NIGHTLY_PROBE_STATUSES, "status", label),
    crypto: parseWasmArtifact(crypto, `${label}.crypto`),
    engine: parseWasmArtifact(engine, `${label}.engine`),
  };
}

function parseEngineWorkerBrowser(
  raw: unknown,
  label: string,
): NightlyEngineWorkerBrowser {
  const {
    browser,
    coldOpenMigrateMs,
    warmFtsMs,
    warmCrdtMs,
    warmPkMs,
    writeTxMs,
    wasmMemoryBytes,
    jsHeapBytes,
  } = expectExactObject(
    raw,
    NIGHTLY_ENGINE_WORKER_BROWSER_KEYS,
    label,
    SUBJECT,
  );
  return {
    browser: expectEnum(browser, NIGHTLY_BROWSERS, "browser", label),
    coldOpenMigrateMs: expectNullableNonNegNumber(
      coldOpenMigrateMs,
      `${label}.coldOpenMigrateMs`,
    ),
    warmFtsMs: expectNullableNonNegNumber(warmFtsMs, `${label}.warmFtsMs`),
    warmCrdtMs: expectNullableNonNegNumber(warmCrdtMs, `${label}.warmCrdtMs`),
    warmPkMs: expectNullableNonNegNumber(warmPkMs, `${label}.warmPkMs`),
    writeTxMs: expectNullableNonNegNumber(writeTxMs, `${label}.writeTxMs`),
    wasmMemoryBytes: expectNullableNonNegInt(
      wasmMemoryBytes,
      `${label}.wasmMemoryBytes`,
    ),
    jsHeapBytes: expectNullableNonNegInt(jsHeapBytes, `${label}.jsHeapBytes`),
  };
}

function parseEngineWorkerProbe(
  raw: unknown,
  label: string,
): NightlyEngineWorkerProbe {
  const { status, bundleGzipBytes, browsers } = expectExactObject(
    raw,
    NIGHTLY_ENGINE_WORKER_PROBE_KEYS,
    label,
    SUBJECT,
  );
  return {
    status: expectEnum(status, NIGHTLY_PROBE_STATUSES, "status", label),
    bundleGzipBytes: expectNullableNonNegInt(
      bundleGzipBytes,
      `${label}.bundleGzipBytes`,
    ),
    browsers: parseUniqueArray(
      browsers,
      `${label}.browsers`,
      "browser",
      parseEngineWorkerBrowser,
      (entry) => entry.browser,
    ),
  };
}

function assertReadyRange(
  minMs: number | null,
  medianMs: number | null,
  maxMs: number | null,
  label: string,
): void {
  if (minMs !== null && medianMs !== null && minMs > medianMs) {
    throw new Error(`readyMinMs exceeds readyMedianMs in ${label}`);
  }
  if (medianMs !== null && maxMs !== null && medianMs > maxMs) {
    throw new Error(`readyMedianMs exceeds readyMaxMs in ${label}`);
  }
  if (minMs !== null && maxMs !== null && minMs > maxMs) {
    throw new Error(`readyMinMs exceeds readyMaxMs in ${label}`);
  }
}

function parseLiveSiteResult(
  raw: unknown,
  label: string,
): NightlyLiveSiteResult {
  const {
    url,
    readyMedianMs: rawMedian,
    readyMinMs: rawMin,
    readyMaxMs: rawMax,
    requests,
    transferredBytes,
    networkDoneMs,
    runs,
  } = expectExactObject(raw, NIGHTLY_LIVE_SITE_KEYS, label, SUBJECT);
  const readyMedianMs = expectNullableNonNegNumber(
    rawMedian,
    `${label}.readyMedianMs`,
  );
  const readyMinMs = expectNullableNonNegNumber(rawMin, `${label}.readyMinMs`);
  const readyMaxMs = expectNullableNonNegNumber(rawMax, `${label}.readyMaxMs`);
  assertReadyRange(readyMinMs, readyMedianMs, readyMaxMs, label);
  return {
    url: expectEnum(url, NIGHTLY_LIVE_SITE_URLS, "url", label),
    readyMedianMs,
    readyMinMs,
    readyMaxMs,
    requests: expectNullableNonNegInt(requests, `${label}.requests`),
    transferredBytes: expectNullableNonNegInt(
      transferredBytes,
      `${label}.transferredBytes`,
    ),
    networkDoneMs: expectNullableNonNegNumber(
      networkDoneMs,
      `${label}.networkDoneMs`,
    ),
    runs: expectNullableNonNegInt(runs, `${label}.runs`),
  };
}

function parseLiveSitesProbe(
  raw: unknown,
  label: string,
): NightlyLiveSitesProbe {
  const { status, sites } = expectExactObject(
    raw,
    NIGHTLY_LIVE_SITES_PROBE_KEYS,
    label,
    SUBJECT,
  );
  return {
    status: expectEnum(status, NIGHTLY_PROBE_STATUSES, "status", label),
    sites: parseUniqueArray(
      sites,
      `${label}.sites`,
      "site url",
      parseLiveSiteResult,
      (entry) => entry.url,
    ),
  };
}

function readNullableIntList(
  obj: Record<string, unknown>,
  label: string,
  keys: readonly string[],
): ReadonlyArray<number | null> {
  return keys.map((key) =>
    expectNullableNonNegInt(obj[key], `${label}.${key}`),
  );
}

function parseInventoryProbe(
  raw: unknown,
  label: string,
): NightlyInventoryProbe {
  const obj = expectExactObject(
    raw,
    NIGHTLY_INVENTORY_PROBE_KEYS,
    label,
    SUBJECT,
  );
  const { status, canaryBudgetsPassing } = obj;
  const ints = readNullableIntList(obj, label, [
    "postgresTables",
    "postgresIndexes",
    "sqliteTables",
    "openApiOperations",
    "canaryBudgetViolations",
  ]);
  return {
    status: expectEnum(status, NIGHTLY_PROBE_STATUSES, "status", label),
    postgresTables: ints[0] ?? null,
    postgresIndexes: ints[1] ?? null,
    sqliteTables: ints[2] ?? null,
    openApiOperations: ints[3] ?? null,
    canaryBudgetsPassing: expectNullableBool(
      canaryBudgetsPassing,
      `${label}.canaryBudgetsPassing`,
    ),
    canaryBudgetViolations: ints[4] ?? null,
  };
}

function parseCanariesProbe(raw: unknown, label: string): NightlyCanariesProbe {
  const obj = expectExactObject(
    raw,
    NIGHTLY_CANARIES_PROBE_KEYS,
    label,
    SUBJECT,
  );
  const { status } = obj;
  const [
    passedPhases = null,
    failedPhases = null,
    totalRequests = null,
    totalRequestBytes = null,
    totalResponseBytes = null,
    totalStatements = null,
    totalWallMs = null,
  ] = readNullableIntList(obj, label, [
    "passedPhases",
    "failedPhases",
    "totalRequests",
    "totalRequestBytes",
    "totalResponseBytes",
    "totalStatements",
    "totalWallMs",
  ]);
  return {
    status: expectEnum(status, NIGHTLY_PROBE_STATUSES, "status", label),
    passedPhases,
    failedPhases,
    totalRequests,
    totalRequestBytes,
    totalResponseBytes,
    totalStatements,
    totalWallMs,
  };
}

function parseRun(raw: unknown, index: number): NightlyProbeRun {
  const label = `runs[${index}]`;
  const {
    date,
    recordedAt: rawRecordedAt,
    revision,
    status,
    wasmSize,
    engineWorker,
    liveSites,
    inventory,
    canaries,
  } = expectExactObject(raw, NIGHTLY_RUN_KEYS, label, SUBJECT);
  if (!isRealCalendarDate(date)) {
    throw new Error(`Invalid YYYY-MM-DD date in ${label}.date`);
  }
  const recordedAt = expectIso(rawRecordedAt, `${label}.recordedAt`);
  if (recordedAt.slice(0, 10) !== date) {
    throw new Error(
      `${label}.date (${date}) does not match recordedAt UTC date (${recordedAt.slice(0, 10)})`,
    );
  }
  return {
    date,
    recordedAt,
    revision: expectPattern(
      revision,
      REVISION_PATTERN,
      `${label}.revision`,
      "40-char lowercase hex SHA",
    ),
    status: expectEnum(status, NIGHTLY_RUN_STATUSES, "status", label),
    wasmSize: parseWasmSizeProbe(wasmSize, `${label}.wasmSize`),
    engineWorker: parseEngineWorkerProbe(engineWorker, `${label}.engineWorker`),
    liveSites: parseLiveSitesProbe(liveSites, `${label}.liveSites`),
    inventory: parseInventoryProbe(inventory, `${label}.inventory`),
    canaries: parseCanariesProbe(canaries, `${label}.canaries`),
  };
}

/** Validate parsed JSON against the closed `NightlyProbesHistory` schema v1. */
export function parseNightlyProbesHistory(raw: unknown): NightlyProbesHistory {
  const { schemaVersion, generatedAt, repo, hardware, runs } =
    expectExactObject(raw, NIGHTLY_PROBES_ROOT_KEYS, "root", SUBJECT);
  if (schemaVersion !== NIGHTLY_PROBES_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported nightly probes schemaVersion '${String(schemaVersion)}'`,
    );
  }
  const parsedRuns = expectArray(runs, "runs").map(parseRun);
  for (let i = 1; i < parsedRuns.length; i += 1) {
    const prev = parsedRuns[i - 1];
    const curr = parsedRuns[i];
    if (
      prev &&
      curr &&
      Date.parse(curr.recordedAt) <= Date.parse(prev.recordedAt)
    ) {
      throw new Error(
        `runs must be strictly ascending by recordedAt (${prev.recordedAt} -> ${curr.recordedAt})`,
      );
    }
  }
  return {
    schemaVersion: NIGHTLY_PROBES_SCHEMA_VERSION,
    generatedAt: expectIso(generatedAt, "generatedAt"),
    repo: expectAllowedCiDeliveryRepo(repo, "repo"),
    hardware: parseHardware(hardware),
    runs: parsedRuns,
  };
}

const nightlyProbesLoader = createExternalJsonLoader(
  parseNightlyProbesHistory,
  {
    label: "Nightly probes summary",
    envName: "NIGHTLY_PROBES_MAX_AGE_HOURS",
  },
);

export const assertNightlyProbesFresh = nightlyProbesLoader.assertFresh;
export const loadNightlyProbes = nightlyProbesLoader.load;
export const loadOptionalNightlyProbes = nightlyProbesLoader.loadOptional;
export { detectNightlyRegressions };
