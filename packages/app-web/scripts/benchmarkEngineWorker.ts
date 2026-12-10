import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { cpus } from "node:os";
import { dirname, resolve } from "node:path";
import { type Browser, chromium, firefox, webkit } from "@playwright/test";
import {
  type RawWorkloadOutput,
  runMemoryFootprintPass,
  runOneColdInit,
  runWarmWorkload,
} from "./benchmarkEngineWorkerBrowser";
import { renderMarkdownReport } from "./benchmarkEngineWorkerMarkdown";
import {
  type BenchmarkCliOptions,
  type BrowserBenchmarkReport,
  type BrowserId,
  type CandidateBrowserReport,
  type CandidateId,
  type ColdInitSample,
  type CrossBrowserBenchmarkReport,
  type MemoryFootprint,
  measureArtifactSizes,
  parseBenchmarkCliArgs,
  summarizeColdInit,
  summarizeLatencies,
} from "./benchmarkEngineWorkerReport";
import { startBenchmarkServer } from "./benchmarkEngineWorkerServer";

function currentGitRevision(): string {
  const repoRoot = resolve(import.meta.dir, "../../..");
  const result = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return result.status === 0 ? result.stdout.trim() : "unknown";
}

async function openBrowserHandle(browserId: BrowserId): Promise<{
  readonly sharedBrowser: Browser | null;
  readonly browserVersion: string;
}> {
  if (browserId === "chromium") {
    const sharedBrowser = await chromium.launch({
      args: ["--enable-precise-memory-info"],
    });
    return { browserVersion: sharedBrowser.version(), sharedBrowser };
  }
  if (browserId === "firefox") {
    const sharedBrowser = await firefox.launch();
    return { browserVersion: sharedBrowser.version(), sharedBrowser };
  }
  const probe = await webkit.launch();
  const browserVersion = probe.version();
  await probe.close();
  return { browserVersion, sharedBrowser: null };
}

function buildCandidateReport(
  candidate: CandidateId,
  coldSamples: readonly ColdInitSample[],
  warm: RawWorkloadOutput,
  memory: MemoryFootprint,
): CandidateBrowserReport {
  return {
    candidate,
    coldInit: summarizeColdInit(coldSamples),
    queries: {
      indexedLookup: summarizeLatencies(warm.indexedLookup),
      listDocuments: summarizeLatencies(warm.listDocuments),
      readDocument: summarizeLatencies(warm.readDocument),
      searchDocuments: summarizeLatencies(warm.searchDocuments),
    },
    transactions: {
      saveDocumentTx: summarizeLatencies(warm.saveDocumentTx),
    },
    memory,
  };
}

async function benchmarkBrowser(
  browserId: BrowserId,
  baseURL: string,
  options: BenchmarkCliOptions,
): Promise<BrowserBenchmarkReport> {
  console.error(`[bench] Starting ${browserId}...`);
  const { sharedBrowser, browserVersion } = await openBrowserHandle(browserId);

  try {
    const engineColdSamples: ColdInitSample[] = [];
    const sqliteColdSamples: ColdInitSample[] = [];
    // Alternate candidates across cold-init runs to avoid ordering bias.
    for (let i = 0; i < options.coldRuns; i += 1) {
      const order: readonly CandidateId[] =
        i % 2 === 0
          ? ["engine-worker", "sqlite-worker"]
          : ["sqlite-worker", "engine-worker"];
      for (const candidate of order) {
        const sample = await runOneColdInit(
          browserId,
          sharedBrowser,
          baseURL,
          candidate,
          i,
        );
        (candidate === "engine-worker"
          ? engineColdSamples
          : sqliteColdSamples
        ).push(sample);
      }
    }

    const engineWarm = await runWarmWorkload(
      browserId,
      sharedBrowser,
      baseURL,
      "engine-worker",
      options,
    );
    const sqliteWarm = await runWarmWorkload(
      browserId,
      sharedBrowser,
      baseURL,
      "sqlite-worker",
      options,
    );
    const engineMemory = await runMemoryFootprintPass(
      browserId,
      sharedBrowser,
      baseURL,
      "engine-worker",
      options,
    );
    const sqliteMemory = await runMemoryFootprintPass(
      browserId,
      sharedBrowser,
      baseURL,
      "sqlite-worker",
      options,
    );

    console.error(`[bench] Completed ${browserId} (${browserVersion}).`);
    return {
      browser: browserId,
      browserVersion,
      persistence: "opfs-sahpool",
      engineWorker: buildCandidateReport(
        "engine-worker",
        engineColdSamples,
        engineWarm,
        engineMemory,
      ),
      sqliteWorker: buildCandidateReport(
        "sqlite-worker",
        sqliteColdSamples,
        sqliteWarm,
        sqliteMemory,
      ),
    };
  } finally {
    await sharedBrowser?.close();
  }
}

function printUsage(): void {
  console.log(
    [
      "Usage: bun scripts/benchmarkEngineWorker.ts [options]",
      "",
      "Options:",
      "  --browsers <list>   Comma-separated subset of chromium,firefox,webkit (default: all)",
      "  --cold-runs <n>     Fresh-context cold-init runs per browser/candidate (default: 5)",
      "  --query-ops <n>     Warm iterations per query workload (default: 200)",
      "  --tx-ops <n>        Warm iterations for multi-statement document saves (default: 30)",
      "  --seed-docs <n>     Seeded note documents before warm queries/txs (default: 20)",
      "  --warmup-ops <n>    Warmup iterations before timing (default: 5)",
      "  --out-json <path>   Write JSON report (relative to INIT_CWD or repo root)",
      "  --out-md <path>     Write Markdown report (relative to INIT_CWD or repo root)",
      "  -h, --help          Show this help message",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const repoRoot = resolve(import.meta.dir, "../../..");
  const initCwd = Reflect.get(process.env, "INIT_CWD");
  const baseDir =
    typeof initCwd === "string" && initCwd.length > 0 ? initCwd : repoRoot;
  const options = parseBenchmarkCliArgs(process.argv.slice(2), baseDir);
  if (options.help) {
    printUsage();
    return;
  }

  const server = await startBenchmarkServer();
  try {
    const bundleSizes = await measureArtifactSizes(server.assetPaths, repoRoot);
    const browserReports: BrowserBenchmarkReport[] = [];
    for (const browserId of options.browsers) {
      browserReports.push(
        await benchmarkBrowser(browserId, server.baseURL, options),
      );
    }

    const report: CrossBrowserBenchmarkReport = {
      schemaVersion: 1,
      recordedAt: new Date().toISOString(),
      revision: currentGitRevision(),
      environment: {
        bunVersion: Bun.version,
        platform: process.platform,
        arch: process.arch,
        cpu: cpus()[0]?.model ?? null,
      },
      config: {
        browsers: options.browsers,
        coldRuns: options.coldRuns,
        queryOps: options.queryOps,
        txOps: options.txOps,
        seedDocuments: options.seedDocuments,
        warmupOps: options.warmupOps,
      },
      bundleSizes,
      browsers: browserReports,
    };

    const markdown = renderMarkdownReport(report);
    if (options.outJson) {
      await mkdir(dirname(options.outJson), { recursive: true });
      await writeFile(options.outJson, `${JSON.stringify(report, null, 2)}\n`);
    }
    if (options.outMd) {
      await mkdir(dirname(options.outMd), { recursive: true });
      await writeFile(options.outMd, markdown);
    }
    console.log(markdown);
  } finally {
    server.stop();
  }
}

if (import.meta.main) {
  await main();
}
