import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { detectNightlyRegressions } from "./nightlyProbes";
import {
  assertMatchingHardware,
  computeNextRecordedAt,
  computeRunStatus,
  DEFAULT_NIGHTLY_PROBE_TIMEOUT_MS,
  defaultNightlyProbesPath,
  extractCanaryReportPath,
  extractJsonFromOutput,
  isCspEvalError,
  mergeNightlyProbesHistory,
  parseCollectNightlyProbesArgs,
  sanitizeCpuModel,
  sanitizeCrateName,
  shouldSkipUnchangedRevision,
  touchNightlyProbesHistory,
} from "./nightlyProbesCollectorLogic";
import {
  emptyCanariesProbe,
  emptyInventoryProbe,
  extractCanariesProbe,
  extractEngineWorkerProbe,
  extractInventoryProbe,
  extractLiveSiteResult,
  extractWasmArtifactSize,
  mergeEngineWorkerBatches,
} from "./nightlyProbesExtractors";
import type { NightlyProbeRun } from "./nightlyProbesTypes";

const REV_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const REV_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

describe("nightlyProbesCollectorLogic", () => {
  test("parses CLI flags, defaults, and rejects invalid arguments", () => {
    const repo = "/workspace/tearleads";
    expect(defaultNightlyProbesPath(repo, {}, () => false)).toBe(
      resolve(repo, "../matrix-artifacts/tearleads/nightly-probes.json"),
    );
    const matrixCheckout = "/workspace/matrix/checkouts/tearleads";
    const sharedArtifacts = resolve(
      matrixCheckout,
      "../../../matrix-artifacts",
    );
    expect(
      defaultNightlyProbesPath(
        matrixCheckout,
        {},
        (candidate) => candidate === sharedArtifacts,
      ),
    ).toBe(resolve(sharedArtifacts, "tearleads/nightly-probes.json"));
    expect(
      defaultNightlyProbesPath(repo, { MATRIX_ARTIFACTS_DIR: "/data/art" }),
    ).toBe(resolve("/data/art/tearleads/nightly-probes.json"));

    const defaults = parseCollectNightlyProbesArgs([], repo, {});
    expect(defaults.force).toBe(false);
    expect(defaults.json).toBe(false);
    expect(defaults.timeoutMs).toBe(DEFAULT_NIGHTLY_PROBE_TIMEOUT_MS);
    expect(defaults.probes).toEqual([
      "wasmSize",
      "engineWorker",
      "liveSites",
      "inventory",
      "canaries",
    ]);

    const parsed = parseCollectNightlyProbesArgs(
      [
        "--out",
        "/tmp/custom.json",
        "--force",
        "--probes",
        "wasmSize,inventory,wasmSize",
        "--timeout-ms",
        "60000",
        "--json",
      ],
      repo,
      {},
    );
    expect(parsed.outPath).toBe(resolve("/tmp/custom.json"));
    expect(parsed.force).toBe(true);
    expect(parsed.probes).toEqual(["wasmSize", "inventory"]);
    expect(parsed.timeoutMs).toBe(60_000);
    expect(parsed.json).toBe(true);

    // Relative --out resolves against INIT_CWD (or repoRoot), not packages/metrics.
    expect(
      parseCollectNightlyProbesArgs(["--out", "out/probes.json"], repo, {})
        .outPath,
    ).toBe(resolve(repo, "out/probes.json"));
    expect(
      parseCollectNightlyProbesArgs(["--out", "out/probes.json"], repo, {
        INIT_CWD: "/caller/dir",
      }).outPath,
    ).toBe(resolve("/caller/dir", "out/probes.json"));

    expect(() =>
      parseCollectNightlyProbesArgs(["--probes", "bogus"], repo, {}),
    ).toThrow(/Unknown probe/);
    expect(() =>
      parseCollectNightlyProbesArgs(["--timeout-ms", "0"], repo, {}),
    ).toThrow(/positive integer/);
    expect(() =>
      parseCollectNightlyProbesArgs(["--unknown"], repo, {}),
    ).toThrow(/Unknown argument/);
    expect(() => parseCollectNightlyProbesArgs(["--out"], repo, {})).toThrow(
      /requires a value/,
    );
  });

  test("sanitizes CPU model and crate names, computes run status, and enforces SHA gate", () => {
    expect(sanitizeCpuModel("Apple M2 Pro")).toBe("Apple M2 Pro");
    expect(sanitizeCpuModel("Intel(R) Core(TM) i9 @ 3.00GHz")).toBe(
      "Intel(R) Core(TM) i9 @ 3.00GHz",
    );
    expect(
      sanitizeCpuModel("dev@host.local /Users/alice deadbeef123456"),
    ).toBeNull();
    expect(sanitizeCpuModel("Apple M2 Pro /Users/alice C:\\Users\\bob")).toBe(
      "Apple M2 Pro",
    );
    expect(sanitizeCpuModel("   ")).toBeNull();
    expect(isCspEvalError("EvalError: Refused to evaluate a string")).toBe(
      true,
    );
    expect(isCspEvalError("Content Security Policy blocked script")).toBe(true);
    expect(isCspEvalError("net::ERR_CONNECTION_TIMED_OUT")).toBe(false);
    expect(sanitizeCrateName("tearleads_proto::v1")).toBe(
      "tearleads_proto::v1",
    );
    expect(sanitizeCrateName("/bad/path<x>")).toBe("_bad_path_x_");

    expect(computeRunStatus(["ok", "ok", "skipped"])).toBe("ok");
    expect(computeRunStatus(["ok", "failed", "skipped"])).toBe("partial");
    expect(computeRunStatus(["failed", "skipped"])).toBe("failed");
    expect(computeRunStatus(["skipped", "skipped"])).toBe("failed");

    const okAllRun: NightlyProbeRun = {
      date: "2026-12-20",
      recordedAt: "2026-12-20T08:00:00.000Z",
      revision: REV_A,
      status: "ok",
      wasmSize: { status: "ok", crypto: null, engine: null },
      engineWorker: { status: "ok", bundleGzipBytes: null, browsers: [] },
      liveSites: { status: "ok", sites: [] },
      inventory: emptyInventoryProbe("ok"),
      canaries: emptyCanariesProbe("ok"),
    };
    const history = mergeNightlyProbesHistory(
      null,
      okAllRun,
      { platform: "darwin", arch: "arm64", cpuModel: "Apple M2 Pro" },
      "2026-12-20T08:00:00.000Z",
    );
    expect(shouldSkipUnchangedRevision(history, REV_A, false)).toBe(true);
    expect(shouldSkipUnchangedRevision(history, REV_A, true)).toBe(false);
    expect(shouldSkipUnchangedRevision(history, REV_B, false)).toBe(false);
    expect(shouldSkipUnchangedRevision(null, REV_A, false)).toBe(false);

    // Subset or failed runs must not suppress a full nightly run on the same HEAD.
    const subsetHistory = mergeNightlyProbesHistory(
      null,
      { ...okAllRun, canaries: emptyCanariesProbe("skipped") },
      history.hardware,
      okAllRun.recordedAt,
    );
    expect(
      shouldSkipUnchangedRevision(subsetHistory, REV_A, false, ["wasmSize"]),
    ).toBe(true);
    expect(shouldSkipUnchangedRevision(subsetHistory, REV_A, false)).toBe(
      false,
    );
    const failedHistory = mergeNightlyProbesHistory(
      null,
      { ...okAllRun, status: "failed" },
      history.hardware,
      okAllRun.recordedAt,
    );
    expect(shouldSkipUnchangedRevision(failedHistory, REV_A, false)).toBe(
      false,
    );
    expect(
      computeNextRecordedAt(history, Date.parse("2026-12-20T07:59:59.000Z")),
    ).toBe("2026-12-20T08:00:01.000Z");

    const nextRun: NightlyProbeRun = {
      ...okAllRun,
      date: "2026-12-21",
      recordedAt: "2026-12-21T08:00:00.000Z",
      revision: REV_B,
    };
    const merged = mergeNightlyProbesHistory(
      history,
      nextRun,
      history.hardware,
      nextRun.recordedAt,
    );
    expect(merged.runs).toHaveLength(2);
    expect(merged.runs[1]?.revision).toBe(REV_B);

    // Skip-refresh updates generatedAt without appending a duplicate run.
    const touched = touchNightlyProbesHistory(
      merged,
      "2026-12-22T08:00:00.000Z",
    );
    expect(touched.generatedAt).toBe("2026-12-22T08:00:00.000Z");
    expect(touched.runs).toHaveLength(2);

    // Hardware mismatch is refused rather than silently overwriting the header.
    const otherHost = {
      platform: "linux",
      arch: "x64",
      cpuModel: "AMD EPYC",
    };
    expect(() => assertMatchingHardware(merged, otherHost)).toThrow(
      /Hardware mismatch/,
    );
    expect(() =>
      mergeNightlyProbesHistory(merged, nextRun, otherHost, nextRun.recordedAt),
    ).toThrow(/Hardware mismatch/);
  });

  test("extracts JSON, canary report paths, and all 5 probe payloads accurately", () => {
    expect(extractJsonFromOutput('mise WARN something\n{"ok":true}\n')).toEqual(
      { ok: true },
    );
    expect(
      extractJsonFromOutput('banner\n{\n  "ok": 1\n}\nfinished {ms: 12}\n'),
    ).toEqual({ ok: 1 });
    expect(() => extractJsonFromOutput("no json here")).toThrow();
    expect(
      extractCanaryReportPath(
        "Summary line\nReport: /tmp/canaries-123.json\nMarkdown: /tmp/a.md\n",
      ),
    ).toBe("/tmp/canaries-123.json");

    // WASM prefers stripped sizes and keeps top 8 crates.
    const wasm = extractWasmArtifactSize({
      report: {
        rawBytes: 2_000_000,
        gzipBytes: 700_000,
        crateGroups: Array.from({ length: 10 }, (_, i) => ({
          crateGroup: `crate::m${i}`,
          bytes: (i + 1) * 1000,
        })),
      },
      stripped: { rawBytes: 1_500_000, gzipBytes: 500_000 },
    });
    expect(wasm.rawBytes).toBe(1_500_000);
    expect(wasm.gzipBytes).toBe(500_000);
    expect(wasm.topCrates).toHaveLength(8);
    expect(wasm.topCrates[0]).toEqual({ crate: "crate::m9", bytes: 10_000 });

    // Engine worker extracts bundle gzip & browser metrics.
    const ew = extractEngineWorkerProbe(
      {
        bundleSizes: {
          totals: { engineWorkerBundle: { gzipBytes: 3_050_000 } },
        },
        browsers: [
          {
            browser: "chromium",
            engineWorker: {
              coldInit: { total: { medianMs: 162.4567 } },
              queries: {
                searchDocuments: { medianMs: 0.803 },
                readDocument: { medianMs: 0.155 },
                indexedLookup: { medianMs: 0.075 },
              },
              transactions: { saveDocumentTx: { medianMs: 15.2 } },
              memory: {
                workerWasmLinearMemoryBytes: 10_289_152,
                cdpWorkerJsHeapUsedBytes: 4_005_972,
              },
            },
          },
        ],
      },
      ["chromium"],
    );
    expect(ew.status).toBe("ok");
    expect(ew.bundleGzipBytes).toBe(3_050_000);
    expect(ew.browsers[0]).toEqual({
      browser: "chromium",
      coldOpenMigrateMs: 162.457,
      warmFtsMs: 0.803,
      warmCrdtMs: 0.155,
      warmPkMs: 0.075,
      writeTxMs: 15.2,
      wasmMemoryBytes: 10_289_152,
      jsHeapBytes: 4_005_972,
    });

    // Live site extracts agent-tool perf measure output.
    const live = extractLiveSiteResult("https://tearleads.com", {
      readyMs: { median: 620, min: 580, max: 690, runs: 5 },
      requests: 14,
      transferredBytes: 310_000,
      networkDoneMs: 605,
    });
    expect(live.readyMedianMs).toBe(620);
    expect(live.transferredBytes).toBe(310_000);

    // Canaries & Inventory paired extraction including budget violations.
    const canaryReport = {
      status: "complete",
      runs: [
        {
          status: "passed",
          wallMs: 9200,
          phases: [
            { budget: { measuredTotal: 10, ceilingTotal: 12 } },
            {
              budget: {
                measuredTotal: 15,
                ceilingTotal: 12,
              },
            },
          ],
        },
      ],
      summary: [
        {
          requests: { min: 10, max: 10 },
          requestBytes: { min: 2000, max: 2000 },
          responseBytes: { min: 5000, max: 5000 },
          statements: { min: 30, max: 30 },
        },
        {
          requests: { min: 15, max: 15 },
          requestBytes: { min: 3000, max: 3000 },
          responseBytes: { min: 8000, max: 8000 },
          statements: { min: 40, max: 40 },
        },
      ],
    };
    const canaries = extractCanariesProbe(canaryReport);
    expect(canaries).toEqual({
      status: "ok",
      passedPhases: 2,
      failedPhases: 0,
      totalRequests: 25,
      totalRequestBytes: 5000,
      totalResponseBytes: 13_000,
      totalStatements: 70,
      totalWallMs: 9200,
    });

    const inv = extractInventoryProbe(
      {
        postgres: { tableCount: 58, indexCount: 180 },
        sqlite: { totalTableCount: 0 },
        openapi: { operationCount: 104 },
        canaries: { budgetAssertionCount: 4, ceilingDrift: [] },
      },
      canaryReport,
    );
    expect(inv).toEqual({
      status: "ok",
      postgresTables: 58,
      postgresIndexes: 180,
      sqliteTables: 0,
      openApiOperations: 104,
      canaryBudgetsPassing: false,
      canaryBudgetViolations: 1,
    });

    // Failed canary run returns null totals (never 0) and does not poison subsequent step baselines.
    const failedCanaryReport = {
      status: "failed",
      runs: [
        {
          status: "failed",
          wallMs: 4100,
          tests: { fail: 1 },
          phases: [{}, {}, {}],
        },
      ],
      summary: [],
    };
    const failedCanary = extractCanariesProbe(failedCanaryReport);
    expect(failedCanary).toEqual({
      status: "failed",
      passedPhases: 0,
      failedPhases: 1,
      totalRequests: null,
      totalRequestBytes: null,
      totalResponseBytes: null,
      totalStatements: null,
      totalWallMs: 4100,
    });
    const makeCanaryRun = (
      date: string,
      recordedAt: string,
      canariesProbe: NightlyProbeRun["canaries"],
    ): NightlyProbeRun => ({
      date,
      recordedAt,
      revision: REV_A,
      status: canariesProbe.status === "ok" ? "ok" : "partial",
      wasmSize: { status: "skipped", crypto: null, engine: null },
      engineWorker: { status: "skipped", bundleGzipBytes: null, browsers: [] },
      liveSites: { status: "skipped", sites: [] },
      inventory: emptyInventoryProbe("skipped"),
      canaries: canariesProbe,
    });
    const regressedCanary = extractCanariesProbe({
      ...canaryReport,
      summary: [
        {
          requests: { min: 40, max: 40 },
          requestBytes: { min: 7000, max: 7000 },
          responseBytes: { min: 18_000, max: 18_000 },
          statements: { min: 90, max: 90 },
        },
      ],
    });
    const canaryRegs = detectNightlyRegressions([
      makeCanaryRun("2026-12-19", "2026-12-19T08:00:00.000Z", canaries),
      makeCanaryRun("2026-12-20", "2026-12-20T08:00:00.000Z", failedCanary),
      makeCanaryRun("2026-12-21", "2026-12-21T08:00:00.000Z", regressedCanary),
    ]);
    expect(
      canaryRegs.find((r) => r.metric === "canaries.totalRequests")
        ?.previousDate,
    ).toBe("2026-12-19");

    // Trailing subset run (--probes liveSites) preserves open alerts from earlier probes.
    const subsetLiveOnly = makeCanaryRun(
      "2026-12-22",
      "2026-12-22T08:00:00.000Z",
      emptyCanariesProbe("skipped"),
    );
    const preserved = detectNightlyRegressions([
      makeCanaryRun("2026-12-19", "2026-12-19T08:00:00.000Z", canaries),
      makeCanaryRun("2026-12-21", "2026-12-21T08:00:00.000Z", regressedCanary),
      subsetLiveOnly,
    ]);
    expect(preserved.some((r) => r.metric === "canaries.totalRequests")).toBe(
      true,
    );

    // Empty inventory and null-median live site fail closed.
    expect(extractInventoryProbe({}).status).toBe("failed");
    expect(() =>
      extractLiveSiteResult("https://tearleads.com", { readyMs: {} }),
    ).toThrow(/Missing readyMs\.median/);
    expect(
      extractInventoryProbe(
        {
          postgres: { tableCount: 58, indexCount: 180 },
          sqlite: { totalTableCount: 0 },
          openapi: { operationCount: 104 },
        },
        failedCanaryReport,
      ),
    ).toMatchObject({
      status: "ok",
      canaryBudgetsPassing: null,
      canaryBudgetViolations: null,
    });

    // Per-browser engine-worker batch merge preserves partial results and sets status accurately.
    const mergedPartial = mergeEngineWorkerBatches([ew, null, null]);
    expect(mergedPartial.status).toBe("failed");
    expect(mergedPartial.bundleGzipBytes).toBe(3_050_000);
    expect(mergedPartial.browsers.map((b) => b.browser)).toEqual(["chromium"]);
  });
});
