#!/usr/bin/env bun
/**
 * Deterministic nightly fixed-hardware performance and drift probes collector.
 * Invokes `perf:wasm-size`, `perf:engine-worker`, `agent-tool perf measure`,
 * `perf:canaries`, and `perf:inventory` as isolated child processes (never
 * importing `packages/performance`), validates the merged append-only history
 * against the closed v1 schema, and writes it atomically.
 */

import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectNightlyRegressions } from "../src/probes/nightlyProbes";
import {
  assertMatchingHardware,
  COLLECT_NIGHTLY_PROBES_USAGE,
  type CollectNightlyProbesOptions,
  computeNextRecordedAt,
  computeRunStatus,
  extractCanaryReportPath,
  extractJsonFromOutput,
  mergeNightlyProbesHistory,
  parseCollectNightlyProbesArgs,
  sanitizeCpuModel,
  shouldSkipUnchangedRevision,
  touchNightlyProbesHistory,
} from "../src/probes/nightlyProbesCollectorLogic";
import {
  emptyCanariesProbe,
  emptyInventoryProbe,
  extractCanariesProbe,
  extractEngineWorkerProbe,
  extractInventoryProbe,
  extractWasmArtifactSize,
  mergeEngineWorkerBatches,
} from "../src/probes/nightlyProbesExtractors";
import {
  NIGHTLY_BROWSERS,
  NIGHTLY_PROBE_NAMES,
  type NightlyBrowserName,
  type NightlyCanariesProbe,
  type NightlyEngineWorkerProbe,
  type NightlyHardwareInfo,
  type NightlyInventoryProbe,
  type NightlyLiveSitesProbe,
  type NightlyProbeRun,
  type NightlyProbesHistory,
  type NightlyWasmArtifactSize,
  type NightlyWasmSizeProbe,
} from "../src/probes/nightlyProbesTypes";
import {
  loadExistingHistory,
  withHistoryLock,
  writeAtomicJson,
} from "./nightlyProbesIo";
import {
  collectLiveSitesProbe,
  runSubprocess,
  type SubprocessResult,
} from "./nightlyProbesLiveSites";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = resolve(scriptDir, "..", "..", "..");

type RunSubprocessFn = (
  command: readonly string[],
  cwd: string,
  timeoutMs: number,
) => Promise<SubprocessResult>;

export interface NightlyCollectorDeps {
  readonly repoRoot?: string;
  readonly runSubprocess?: RunSubprocessFn;
  readonly collectLiveSites?: (
    repoRoot: string,
    timeoutMs: number,
  ) => Promise<NightlyLiveSitesProbe>;
  readonly hardware?: NightlyHardwareInfo;
  readonly now?: () => number;
}

type ResolvedDeps = Required<NightlyCollectorDeps>;

function resolveDeps(deps: NightlyCollectorDeps): ResolvedDeps {
  return {
    repoRoot: deps.repoRoot ?? defaultRepoRoot,
    runSubprocess: deps.runSubprocess ?? runSubprocess,
    collectLiveSites: deps.collectLiveSites ?? collectLiveSitesProbe,
    hardware: deps.hardware ?? {
      platform: process.platform,
      arch: process.arch,
      cpuModel: sanitizeCpuModel(cpus()[0]?.model),
    },
    now: deps.now ?? Date.now,
  };
}

async function resolveHeadRevision(deps: ResolvedDeps): Promise<string> {
  const result = await deps.runSubprocess(
    ["git", "rev-parse", "HEAD"],
    deps.repoRoot,
    15_000,
  );
  const sha = result.stdout.trim();
  if (result.exitCode !== 0 || !/^[0-9a-f]{40}$/u.test(sha)) {
    throw new Error("Failed to resolve 40-char git HEAD revision");
  }
  return sha;
}

async function ensureRuntimeBuilt(
  deps: ResolvedDeps,
  timeoutMs: number,
): Promise<void> {
  const res = await deps.runSubprocess(
    [process.execPath, "run", "--silent", "build:runtime"],
    deps.repoRoot,
    Math.max(timeoutMs, 600_000),
  );
  if (res.exitCode !== 0 || res.timedOut) {
    throw new Error("Runtime build prerequisite failed");
  }
}

async function runWasmArtifactProbe(
  deps: ResolvedDeps,
  engine: boolean,
  timeoutMs: number,
): Promise<NightlyWasmArtifactSize | null> {
  const args = [
    process.execPath,
    "run",
    "--silent",
    "perf:wasm-size",
    "--",
    ...(engine ? ["--engine"] : []),
    "--symbols",
    "--json",
  ];
  const res = await deps.runSubprocess(args, deps.repoRoot, timeoutMs);
  if (res.exitCode !== 0 || res.timedOut) return null;
  return extractWasmArtifactSize(extractJsonFromOutput(res.stdout));
}

async function collectWasmSizeProbe(
  deps: ResolvedDeps,
  timeoutMs: number,
): Promise<NightlyWasmSizeProbe> {
  const safeRun = async (engine: boolean) => {
    try {
      return await runWasmArtifactProbe(deps, engine, timeoutMs);
    } catch {
      return null;
    }
  };
  const crypto = await safeRun(false);
  const engine = await safeRun(true);
  return {
    status: crypto !== null && engine !== null ? "ok" : "failed",
    crypto,
    engine,
  };
}

async function runSingleEngineWorkerBatch(
  deps: ResolvedDeps,
  browsers: readonly NightlyBrowserName[],
  outJson: string,
  timeoutMs: number,
): Promise<NightlyEngineWorkerProbe | null> {
  const args = [
    process.execPath,
    "run",
    "--silent",
    "perf:engine-worker",
    "--",
    "--browsers",
    browsers.join(","),
    "--out-json",
    outJson,
  ];
  const res = await deps.runSubprocess(args, deps.repoRoot, timeoutMs);
  if (res.exitCode !== 0 || res.timedOut || !existsSync(outJson)) return null;
  return extractEngineWorkerProbe(
    JSON.parse(await readFile(outJson, "utf8")),
    browsers,
  );
}

async function collectEngineWorkerProbe(
  deps: ResolvedDeps,
  scratchDir: string,
  timeoutMs: number,
): Promise<NightlyEngineWorkerProbe> {
  let combined: NightlyEngineWorkerProbe | null = null;
  try {
    combined = await runSingleEngineWorkerBatch(
      deps,
      NIGHTLY_BROWSERS,
      join(scratchDir, "engine-worker-all.json"),
      timeoutMs,
    );
    if (combined && combined.status === "ok") return combined;
  } catch {
    combined = null;
  }

  const captured = new Set(combined?.browsers.map((b) => b.browser) ?? []);
  const missing = NIGHTLY_BROWSERS.filter((browser) => !captured.has(browser));
  const batches: Array<NightlyEngineWorkerProbe | null> = [combined];
  for (const browser of missing) {
    try {
      batches.push(
        await runSingleEngineWorkerBatch(
          deps,
          [browser],
          join(scratchDir, `engine-worker-${browser}.json`),
          timeoutMs,
        ),
      );
    } catch {
      batches.push(null);
    }
  }
  return mergeEngineWorkerBatches(batches, NIGHTLY_BROWSERS);
}

async function collectCanariesProbe(
  deps: ResolvedDeps,
  timeoutMs: number,
): Promise<{
  readonly probe: NightlyCanariesProbe;
  readonly rawReport?: unknown;
  readonly completeReportPath?: string;
}> {
  try {
    const res = await deps.runSubprocess(
      [
        process.execPath,
        "run",
        "--silent",
        "perf:canaries",
        "--",
        "--samples",
        "1",
        "--statements",
      ],
      deps.repoRoot,
      timeoutMs,
    );
    if (res.timedOut) return { probe: emptyCanariesProbe("failed") };
    const reportPath = extractCanaryReportPath(res.stdout);
    if (!reportPath || !existsSync(reportPath)) {
      return { probe: emptyCanariesProbe("failed") };
    }
    const rawReport: unknown = JSON.parse(await readFile(reportPath, "utf8"));
    const probe = extractCanariesProbe(rawReport);
    return {
      probe,
      rawReport,
      ...(probe.status === "ok" ? { completeReportPath: reportPath } : {}),
    };
  } catch {
    return { probe: emptyCanariesProbe("failed") };
  }
}

async function collectInventoryProbe(
  deps: ResolvedDeps,
  timeoutMs: number,
  canaryInfo: {
    readonly rawReport?: unknown;
    readonly completeReportPath?: string;
  },
): Promise<NightlyInventoryProbe> {
  try {
    const args = [
      process.execPath,
      "run",
      "--silent",
      "perf:inventory",
      "--",
      "--json",
      ...(canaryInfo.completeReportPath
        ? ["--canaries", canaryInfo.completeReportPath]
        : []),
    ];
    const res = await deps.runSubprocess(args, deps.repoRoot, timeoutMs);
    if (res.exitCode !== 0 || res.timedOut) {
      return emptyInventoryProbe("failed");
    }
    return extractInventoryProbe(
      extractJsonFromOutput(res.stdout),
      canaryInfo.rawReport,
    );
  } catch {
    return emptyInventoryProbe("failed");
  }
}

async function collectSelectedProbes(
  deps: ResolvedDeps,
  selected: ReadonlySet<string>,
  scratchDir: string,
  timeoutMs: number,
): Promise<
  Pick<
    NightlyProbeRun,
    "wasmSize" | "engineWorker" | "liveSites" | "inventory" | "canaries"
  >
> {
  let runtimeReady = true;
  if (selected.has("engineWorker") || selected.has("canaries")) {
    try {
      await ensureRuntimeBuilt(deps, timeoutMs);
    } catch {
      runtimeReady = false;
    }
  }
  const wasmSize: NightlyWasmSizeProbe = selected.has("wasmSize")
    ? await collectWasmSizeProbe(deps, timeoutMs)
    : { status: "skipped", crypto: null, engine: null };
  const engineWorker: NightlyEngineWorkerProbe = !selected.has("engineWorker")
    ? { status: "skipped", bundleGzipBytes: null, browsers: [] }
    : runtimeReady
      ? await collectEngineWorkerProbe(deps, scratchDir, timeoutMs)
      : { status: "failed", bundleGzipBytes: null, browsers: [] };
  const liveSites: NightlyLiveSitesProbe = selected.has("liveSites")
    ? await deps.collectLiveSites(deps.repoRoot, timeoutMs)
    : { status: "skipped", sites: [] };
  const canaryResult = !selected.has("canaries")
    ? { probe: emptyCanariesProbe("skipped") }
    : runtimeReady
      ? await collectCanariesProbe(deps, timeoutMs)
      : { probe: emptyCanariesProbe("failed") };
  const inventory: NightlyInventoryProbe = selected.has("inventory")
    ? await collectInventoryProbe(deps, timeoutMs, canaryResult)
    : emptyInventoryProbe("skipped");
  return {
    wasmSize,
    engineWorker,
    liveSites,
    inventory,
    canaries: canaryResult.probe,
  };
}

function buildRecordedReceipt(
  run: NightlyProbeRun,
  merged: NightlyProbesHistory,
) {
  const regressions = detectNightlyRegressions(merged.runs);
  return {
    skipped: false as const,
    date: run.date,
    recordedAt: run.recordedAt,
    revision: run.revision,
    status: run.status,
    runCount: merged.runs.length,
    probes: {
      wasmSize: run.wasmSize.status,
      engineWorker: run.engineWorker.status,
      liveSites: run.liveSites.status,
      inventory: run.inventory.status,
      canaries: run.canaries.status,
    },
    regressionCount: regressions.length,
    regressions: regressions.map(({ probe, metric, severity, detail }) => ({
      probe,
      metric,
      severity,
      detail,
    })),
  };
}

export async function runNightlyProbesCollector(
  options: CollectNightlyProbesOptions,
  rawDeps: NightlyCollectorDeps = {},
) {
  const deps = resolveDeps(rawDeps);
  const revision = await resolveHeadRevision(deps);
  const skippedReceipt = await withHistoryLock(options.outPath, async () => {
    const existing = await loadExistingHistory(options.outPath);
    assertMatchingHardware(existing, deps.hardware);
    if (
      !existing ||
      !shouldSkipUnchangedRevision(
        existing,
        revision,
        options.force,
        options.probes,
      )
    ) {
      return null;
    }
    const refreshedAt = new Date(deps.now()).toISOString();
    await writeAtomicJson(
      options.outPath,
      touchNightlyProbesHistory(existing, refreshedAt),
    );
    return {
      skipped: true as const,
      reason: "revision-unchanged" as const,
      revision,
      generatedAt: refreshedAt,
    };
  });
  if (skippedReceipt) return skippedReceipt;

  const scratchDir = await mkdtemp(join(tmpdir(), "tearleads-nightly-probes-"));
  try {
    const probes = await collectSelectedProbes(
      deps,
      new Set(options.probes),
      scratchDir,
      options.timeoutMs,
    );
    return await withHistoryLock(options.outPath, async () => {
      const latestExisting = await loadExistingHistory(options.outPath);
      assertMatchingHardware(latestExisting, deps.hardware);
      const recordedAt = computeNextRecordedAt(latestExisting, deps.now());
      const run: NightlyProbeRun = {
        date: recordedAt.slice(0, 10),
        recordedAt,
        revision,
        status: computeRunStatus(
          NIGHTLY_PROBE_NAMES.map((name) => probes[name].status),
        ),
        ...probes,
      };
      const merged = mergeNightlyProbesHistory(
        latestExisting,
        run,
        deps.hardware,
        recordedAt,
      );
      await writeAtomicJson(options.outPath, merged);
      return buildRecordedReceipt(run, merged);
    });
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const options = parseCollectNightlyProbesArgs(
    process.argv.slice(2),
    defaultRepoRoot,
  );
  if (options.help) {
    console.log(COLLECT_NIGHTLY_PROBES_USAGE);
    return;
  }
  const receipt = await runNightlyProbesCollector(options);
  console.log(
    options.json
      ? JSON.stringify(receipt)
      : receipt.skipped
        ? `Skipped nightly probes: HEAD ${receipt.revision.slice(0, 9)} already recorded (refreshed generatedAt).`
        : `Recorded nightly probe run ${receipt.date} (${receipt.revision.slice(0, 9)}, status=${receipt.status}, runs=${receipt.runCount}, regressions=${receipt.regressionCount}).`,
  );
}

if (import.meta.main) {
  await main();
}
