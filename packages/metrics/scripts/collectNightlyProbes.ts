#!/usr/bin/env bun
/**
 * Deterministic nightly fixed-hardware performance and drift probes collector.
 * Invokes `perf:wasm-size`, `perf:engine-worker`, `agent-tool perf measure`,
 * `perf:canaries`, and `perf:inventory` as isolated child processes (never
 * importing `packages/performance`), validates the merged append-only history
 * against the closed v1 schema, and writes it atomically.
 */

import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  detectNightlyRegressions,
  parseNightlyProbesHistory,
} from "../src/nightlyProbes";
import {
  assertMatchingHardware,
  COLLECT_NIGHTLY_PROBES_USAGE,
  computeRunStatus,
  extractCanaryReportPath,
  extractJsonFromOutput,
  mergeNightlyProbesHistory,
  parseCollectNightlyProbesArgs,
  sanitizeCpuModel,
  shouldSkipUnchangedRevision,
  touchNightlyProbesHistory,
} from "../src/nightlyProbesCollectorLogic";
import {
  emptyCanariesProbe,
  emptyInventoryProbe,
  extractCanariesProbe,
  extractEngineWorkerProbe,
  extractInventoryProbe,
  extractWasmArtifactSize,
  mergeEngineWorkerBatches,
} from "../src/nightlyProbesExtractors";
import {
  NIGHTLY_BROWSERS,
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
} from "../src/nightlyProbesTypes";
import { collectLiveSitesProbe, runSubprocess } from "./nightlyProbesLiveSites";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..", "..", "..");

async function resolveHeadRevision(): Promise<string> {
  const result = await runSubprocess(
    ["git", "rev-parse", "HEAD"],
    repoRoot,
    15_000,
  );
  const sha = result.stdout.trim();
  if (result.exitCode !== 0 || !/^[0-9a-f]{40}$/u.test(sha)) {
    throw new Error("Failed to resolve 40-char git HEAD revision");
  }
  return sha;
}

async function loadExistingHistory(
  filePath: string,
): Promise<NightlyProbesHistory | null> {
  if (!existsSync(filePath)) return null;
  const raw: unknown = JSON.parse(await readFile(filePath, "utf8"));
  return parseNightlyProbesHistory(raw);
}

async function ensureRuntimeBuilt(timeoutMs: number): Promise<void> {
  const required = [
    join(repoRoot, "packages", "client-sdk", "dist", "index.js"),
    join(
      repoRoot,
      "packages",
      "client-sdk",
      "dist",
      "sqlite",
      "engine-worker.js",
    ),
    join(
      repoRoot,
      "packages",
      "client-sdk",
      "dist",
      "sqlite",
      "tearleads_engine_wasm.wasm",
    ),
  ];
  if (required.every((filePath) => existsSync(filePath))) return;
  const res = await runSubprocess(
    [process.execPath, "run", "--silent", "build:runtime"],
    repoRoot,
    Math.max(timeoutMs, 600_000),
  );
  if (res.exitCode !== 0 || res.timedOut) {
    throw new Error("Runtime build prerequisite failed");
  }
}

async function runWasmArtifactProbe(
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
  const res = await runSubprocess(args, repoRoot, timeoutMs);
  if (res.exitCode !== 0 || res.timedOut) return null;
  return extractWasmArtifactSize(extractJsonFromOutput(res.stdout));
}

async function collectWasmSizeProbe(
  timeoutMs: number,
): Promise<NightlyWasmSizeProbe> {
  let crypto: NightlyWasmArtifactSize | null = null;
  let engine: NightlyWasmArtifactSize | null = null;
  try {
    crypto = await runWasmArtifactProbe(false, timeoutMs);
  } catch {
    crypto = null;
  }
  try {
    engine = await runWasmArtifactProbe(true, timeoutMs);
  } catch {
    engine = null;
  }
  return {
    status: crypto !== null && engine !== null ? "ok" : "failed",
    crypto,
    engine,
  };
}

async function runSingleEngineWorkerBatch(
  browsers: readonly NightlyBrowserName[],
  outJson: string,
  timeoutMs: number,
): Promise<NightlyEngineWorkerProbe | null> {
  const res = await runSubprocess(
    [
      process.execPath,
      "run",
      "--silent",
      "perf:engine-worker",
      "--",
      "--browsers",
      browsers.join(","),
      "--out-json",
      outJson,
    ],
    repoRoot,
    timeoutMs,
  );
  if (res.exitCode !== 0 || res.timedOut || !existsSync(outJson)) return null;
  const parsed: unknown = JSON.parse(await readFile(outJson, "utf8"));
  return extractEngineWorkerProbe(parsed, browsers);
}

async function collectEngineWorkerProbe(
  scratchDir: string,
  timeoutMs: number,
): Promise<NightlyEngineWorkerProbe> {
  try {
    const combined = await runSingleEngineWorkerBatch(
      NIGHTLY_BROWSERS,
      join(scratchDir, "engine-worker-all.json"),
      timeoutMs,
    );
    if (combined && combined.status === "ok") return combined;
  } catch {
    // Fall back to per-browser isolation so one missing browser does not discard the rest.
  }

  const batches: Array<NightlyEngineWorkerProbe | null> = [];
  for (const browser of NIGHTLY_BROWSERS) {
    try {
      batches.push(
        await runSingleEngineWorkerBatch(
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

async function collectCanariesProbe(timeoutMs: number): Promise<{
  readonly probe: NightlyCanariesProbe;
  readonly rawReport?: unknown;
  readonly completeReportPath?: string;
}> {
  try {
    const res = await runSubprocess(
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
      repoRoot,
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
    const res = await runSubprocess(args, repoRoot, timeoutMs);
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

async function writeAtomicJson(
  outPath: string,
  history: NightlyProbesHistory,
): Promise<void> {
  await mkdir(dirname(outPath), { recursive: true });
  const tmpPath = join(
    dirname(outPath),
    `.nightly-probes.${process.pid}.${Date.now()}.tmp`,
  );
  try {
    await writeFile(tmpPath, `${JSON.stringify(history, null, 2)}\n`, "utf8");
    await rename(tmpPath, outPath);
  } catch (error) {
    await rm(tmpPath, { force: true });
    throw error;
  }
}

async function collectSelectedProbes(
  selected: ReadonlySet<string>,
  scratchDir: string,
  timeoutMs: number,
): Promise<{
  readonly wasmSize: NightlyWasmSizeProbe;
  readonly engineWorker: NightlyEngineWorkerProbe;
  readonly liveSites: NightlyLiveSitesProbe;
  readonly inventory: NightlyInventoryProbe;
  readonly canaries: NightlyCanariesProbe;
}> {
  if (selected.has("engineWorker") || selected.has("canaries")) {
    try {
      await ensureRuntimeBuilt(timeoutMs);
    } catch {
      // Individual probes will record failed status if runtime artifacts remain missing.
    }
  }
  const wasmSize: NightlyWasmSizeProbe = selected.has("wasmSize")
    ? await collectWasmSizeProbe(timeoutMs)
    : { status: "skipped", crypto: null, engine: null };
  const engineWorker: NightlyEngineWorkerProbe = selected.has("engineWorker")
    ? await collectEngineWorkerProbe(scratchDir, timeoutMs)
    : { status: "skipped", bundleGzipBytes: null, browsers: [] };
  const liveSites: NightlyLiveSitesProbe = selected.has("liveSites")
    ? await collectLiveSitesProbe(repoRoot, timeoutMs)
    : { status: "skipped", sites: [] };
  const canaryResult = selected.has("canaries")
    ? await collectCanariesProbe(timeoutMs)
    : { probe: emptyCanariesProbe("skipped") };
  const inventory: NightlyInventoryProbe = selected.has("inventory")
    ? await collectInventoryProbe(timeoutMs, canaryResult)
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
    skipped: false,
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
    regressions: regressions.map((item) => ({
      probe: item.probe,
      metric: item.metric,
      severity: item.severity,
      detail: item.detail,
    })),
  };
}

async function main(): Promise<void> {
  const options = parseCollectNightlyProbesArgs(
    process.argv.slice(2),
    repoRoot,
  );
  if (options.help) {
    console.log(COLLECT_NIGHTLY_PROBES_USAGE);
    return;
  }

  const [revision, existing] = await Promise.all([
    resolveHeadRevision(),
    loadExistingHistory(options.outPath),
  ]);
  const hardware: NightlyHardwareInfo = {
    platform: process.platform,
    arch: process.arch,
    cpuModel: sanitizeCpuModel(cpus()[0]?.model),
  };
  assertMatchingHardware(existing, hardware);

  if (
    existing &&
    shouldSkipUnchangedRevision(existing, revision, options.force)
  ) {
    const refreshedAt = new Date().toISOString();
    await writeAtomicJson(
      options.outPath,
      touchNightlyProbesHistory(existing, refreshedAt),
    );
    const receipt = {
      skipped: true,
      reason: "revision-unchanged",
      revision,
      generatedAt: refreshedAt,
    };
    console.log(
      options.json
        ? JSON.stringify(receipt)
        : `Skipped nightly probes: HEAD ${revision.slice(0, 9)} already recorded (refreshed generatedAt).`,
    );
    return;
  }

  const scratchDir = await mkdtemp(join(tmpdir(), "tearleads-nightly-probes-"));
  try {
    const probes = await collectSelectedProbes(
      new Set(options.probes),
      scratchDir,
      options.timeoutMs,
    );
    const prevLatestMs = existing?.runs.at(-1)
      ? Date.parse(existing.runs.at(-1)?.recordedAt ?? "")
      : 0;
    const recordedAt = new Date(
      Math.max(Date.now(), prevLatestMs + 1000),
    ).toISOString();
    const run: NightlyProbeRun = {
      date: recordedAt.slice(0, 10),
      recordedAt,
      revision,
      status: computeRunStatus([
        probes.wasmSize.status,
        probes.engineWorker.status,
        probes.liveSites.status,
        probes.inventory.status,
        probes.canaries.status,
      ]),
      ...probes,
    };
    const merged = mergeNightlyProbesHistory(
      existing,
      run,
      hardware,
      recordedAt,
    );
    await writeAtomicJson(options.outPath, merged);

    const receipt = buildRecordedReceipt(run, merged);
    console.log(
      options.json
        ? JSON.stringify(receipt)
        : `Recorded nightly probe run ${run.date} (${run.revision.slice(0, 9)}, status=${run.status}, runs=${merged.runs.length}, regressions=${receipt.regressionCount}).`,
    );
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
}

await main();
