import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
  webkit,
} from "@playwright/test";
import type { BrowserMemorySnapshot } from "./benchClientMemory";
import type {
  BenchmarkCliOptions,
  BrowserId,
  ColdInitSample,
  MemoryFootprint,
} from "./benchmarkEngineWorkerReport";

export interface RawWorkloadOutput {
  readonly indexedLookup: readonly number[];
  readonly listDocuments: readonly number[];
  readonly searchDocuments: readonly number[];
  readonly readDocument: readonly number[];
  readonly saveDocumentTx: readonly number[];
}

interface CdpHeapSnapshot {
  readonly cdpPageJsHeapUsedBytes: number | null;
  readonly cdpPageJsHeapTotalBytes: number | null;
  readonly cdpWorkerJsHeapUsedBytes: number | null;
  readonly cdpWorkerJsHeapTotalBytes: number | null;
}

const BENCH_KEY = "b".repeat(64);

function readCdpMetric(
  metrics: readonly { readonly name: string; readonly value: number }[],
  metricName: string,
): number | null {
  const entry = metrics.find((item) => item.name === metricName);
  return entry && Number.isFinite(entry.value) ? Math.round(entry.value) : null;
}

interface ChromiumCdpTracker {
  readonly sample: () => Promise<CdpHeapSnapshot>;
  readonly close: () => Promise<void>;
}

function parseWorkerHeapResponse(
  message: string,
): { readonly usedSize?: number; readonly totalSize?: number } | null {
  try {
    const parsed = JSON.parse(message) as {
      readonly id?: number;
      readonly result?: {
        readonly usedSize?: number;
        readonly totalSize?: number;
      };
    };
    return parsed.id === 1 ? (parsed.result ?? null) : null;
  } catch {
    return null;
  }
}

async function queryWorkerCdpHeap(
  pageCdp: CDPSession,
  targetSessionId: string,
): Promise<{ readonly used: number | null; readonly total: number | null }> {
  try {
    const heapUsage = await new Promise<{
      readonly usedSize?: number;
      readonly totalSize?: number;
    } | null>((resolveUsage) => {
      const timer = setTimeout(() => {
        pageCdp.off("Target.receivedMessageFromTarget", onMessage);
        resolveUsage(null);
      }, 2_000);
      const onMessage = (event: {
        readonly sessionId: string;
        readonly message: string;
      }) => {
        if (event.sessionId !== targetSessionId) return;
        const result = parseWorkerHeapResponse(event.message);
        if (!result) return;
        clearTimeout(timer);
        pageCdp.off("Target.receivedMessageFromTarget", onMessage);
        resolveUsage(result);
      };
      pageCdp.on("Target.receivedMessageFromTarget", onMessage);
      void pageCdp
        .send("Target.sendMessageToTarget", {
          message: JSON.stringify({ id: 1, method: "Runtime.getHeapUsage" }),
          sessionId: targetSessionId,
        })
        .catch(() => {
          clearTimeout(timer);
          pageCdp.off("Target.receivedMessageFromTarget", onMessage);
          resolveUsage(null);
        });
    });
    const toRounded = (value: number | undefined): number | null =>
      typeof value === "number" && Number.isFinite(value)
        ? Math.round(value)
        : null;
    return {
      total: toRounded(heapUsage?.totalSize),
      used: toRounded(heapUsage?.usedSize),
    };
  } catch {
    return { total: null, used: null };
  }
}

async function attachChromiumCdpTracker(
  context: BrowserContext,
  page: Page,
  workerUrlSubstring: string,
): Promise<ChromiumCdpTracker | null> {
  let pageCdp: CDPSession;
  try {
    pageCdp = await context.newCDPSession(page);
  } catch {
    return null;
  }

  let workerSessionId: string | null = null;
  const onAttached = (event: {
    readonly sessionId: string;
    readonly targetInfo: { readonly type: string; readonly url: string };
  }) => {
    if (
      event.targetInfo.type === "worker" &&
      event.targetInfo.url.includes(workerUrlSubstring)
    ) {
      workerSessionId = event.sessionId;
    }
  };
  pageCdp.on("Target.attachedToTarget", onAttached);

  try {
    await pageCdp.send("Performance.enable");
    await pageCdp.send("Target.setAutoAttach", {
      autoAttach: true,
      flatten: false,
      waitForDebuggerOnStart: false,
    });
  } catch {
    pageCdp.off("Target.attachedToTarget", onAttached);
    await pageCdp.detach().catch(() => undefined);
    return null;
  }

  return {
    async sample(): Promise<CdpHeapSnapshot> {
      let cdpPageJsHeapUsedBytes: number | null = null;
      let cdpPageJsHeapTotalBytes: number | null = null;
      try {
        const { metrics } = await pageCdp.send("Performance.getMetrics");
        cdpPageJsHeapUsedBytes = readCdpMetric(metrics, "JSHeapUsedSize");
        cdpPageJsHeapTotalBytes = readCdpMetric(metrics, "JSHeapTotalSize");
      } catch {
        // Page metrics unavailable.
      }
      const worker = workerSessionId
        ? await queryWorkerCdpHeap(pageCdp, workerSessionId)
        : { total: null, used: null };
      return {
        cdpPageJsHeapUsedBytes,
        cdpPageJsHeapTotalBytes,
        cdpWorkerJsHeapUsedBytes: worker.used,
        cdpWorkerJsHeapTotalBytes: worker.total,
      };
    },
    async close(): Promise<void> {
      pageCdp.off("Target.attachedToTarget", onAttached);
      await pageCdp.detach().catch(() => undefined);
    },
  };
}

async function withFreshContext<T>(
  browserId: BrowserId,
  sharedBrowser: Browser | null,
  baseURL: string,
  fn: (context: BrowserContext, page: Page) => Promise<T>,
): Promise<T> {
  if (browserId === "webkit") {
    // WebKit requires a persistent profile directory to enable OPFS SyncAccessHandle
    // (non-persistent contexts run in Private Browsing where getDirectory() rejects).
    const userDataDir = await mkdtemp(
      join(tmpdir(), "tearleads-bench-webkit-"),
    );
    const context = await webkit.launchPersistentContext(userDataDir, {
      baseURL,
    });
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      return await fn(context, page);
    } finally {
      try {
        await context.close();
      } finally {
        await rm(userDataDir, { force: true, recursive: true });
      }
    }
  }

  if (!sharedBrowser) {
    throw new Error(`Missing browser instance for ${browserId}`);
  }
  const context = await sharedBrowser.newContext({ baseURL });
  try {
    const page = await context.newPage();
    return await fn(context, page);
  } finally {
    await context.close();
  }
}

async function gotoBenchPage(page: Page): Promise<void> {
  await page.goto("/bench/engine", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    (expected) => document.querySelector("output")?.textContent === expected,
    "Engine benchmark ready",
    { timeout: 15_000 },
  );
}

interface WorkloadInput {
  readonly probeMemory: boolean;
  readonly queryOps: number;
  readonly seedDocuments: number;
  readonly txOps: number;
  readonly warmupOps: number;
}

/** What each of the page's methods takes besides a database, and returns. */
interface BenchMethods {
  readonly runColdInit: {
    readonly input: unknown;
    readonly result: ColdInitSample;
  };
  readonly runMemoryPass: {
    readonly input: WorkloadInput;
    readonly result: BrowserMemorySnapshot;
  };
  readonly runWorkload: {
    readonly input: WorkloadInput;
    readonly result: RawWorkloadOutput;
  };
}

/**
 * Has the page run `method` with the engine worker at `workerUrl`, on a new
 * database whose name starts with `label`.
 */
async function runOnPage<Method extends keyof BenchMethods>(
  page: Page,
  method: Method,
  label: string,
  input: { readonly workerUrl: string } & BenchMethods[Method]["input"],
): Promise<BenchMethods[Method]["result"]> {
  const suffix = `${label}-${crypto.randomUUID().slice(0, 8)}`;
  const params = {
    ...input,
    dbName: `bench-engine-${suffix}`,
    key: BENCH_KEY,
    runtimePeerSeed: `peer-${suffix}`,
    scopeKey: `scope-${suffix}`,
  };
  return page.evaluate(
    (call) => {
      const api = Reflect.get(globalThis, "__tearleadsEngineBench") as
        | Record<
            string,
            (
              input: typeof call.params,
            ) => Promise<BenchMethods[Method]["result"]>
          >
        | undefined;
      const run = api?.[call.method];
      if (!run) throw new Error(`The page has no ${call.method}`);
      return run(call.params);
    },
    { method: String(method), params },
  );
}

function workloadSizes({
  queryOps,
  seedDocuments,
  txOps,
  warmupOps,
}: BenchmarkCliOptions) {
  return { queryOps, seedDocuments, txOps, warmupOps };
}

export async function runOneColdInit(
  browserId: BrowserId,
  sharedBrowser: Browser | null,
  baseURL: string,
  iteration: number,
): Promise<ColdInitSample> {
  return withFreshContext(
    browserId,
    sharedBrowser,
    baseURL,
    async (_, page) => {
      await gotoBenchPage(page);
      return runOnPage(page, "runColdInit", `${browserId}-cold-${iteration}`, {
        workerUrl: "/engine-worker.js",
      });
    },
  );
}

export async function runWarmWorkload(
  browserId: BrowserId,
  sharedBrowser: Browser | null,
  baseURL: string,
  options: BenchmarkCliOptions,
): Promise<RawWorkloadOutput> {
  return withFreshContext(
    browserId,
    sharedBrowser,
    baseURL,
    async (_, page) => {
      await gotoBenchPage(page);
      return runOnPage(page, "runWorkload", `${browserId}-warm`, {
        ...workloadSizes(options),
        probeMemory: false,
        workerUrl: "/engine-worker.js",
      });
    },
  );
}

export async function runMemoryFootprintPass(
  browserId: BrowserId,
  sharedBrowser: Browser | null,
  baseURL: string,
  options: BenchmarkCliOptions,
): Promise<MemoryFootprint> {
  return withFreshContext(
    browserId,
    sharedBrowser,
    baseURL,
    async (context, page) => {
      await gotoBenchPage(page);
      const workerUrl = "/mem-probe-engine-worker.js";
      const globalKey = "__tearleadsEngineBench";
      const cdpTracker =
        browserId === "chromium"
          ? await attachChromiumCdpTracker(context, page, workerUrl)
          : null;
      try {
        const snapshot = await runOnPage(
          page,
          "runMemoryPass",
          `${browserId}-mem`,
          { ...workloadSizes(options), probeMemory: true, workerUrl },
        );
        const cdp = cdpTracker
          ? await cdpTracker.sample()
          : {
              cdpPageJsHeapUsedBytes: null,
              cdpPageJsHeapTotalBytes: null,
              cdpWorkerJsHeapUsedBytes: null,
              cdpWorkerJsHeapTotalBytes: null,
            };
        return {
          workerWasmLinearMemoryBytes: snapshot.wasmLinearMemoryBytes,
          workerWasmMemoryCount: snapshot.wasmMemoryCount,
          workerJsHeapUsedBytes: snapshot.workerJsHeapUsedBytes,
          workerJsHeapTotalBytes: snapshot.workerJsHeapTotalBytes,
          pageJsHeapUsedBytes: snapshot.pageJsHeapUsedBytes,
          pageJsHeapTotalBytes: snapshot.pageJsHeapTotalBytes,
          ...cdp,
        };
      } finally {
        await cdpTracker?.close().catch(() => undefined);
        await page
          .evaluate((key) => {
            const api = Reflect.get(globalThis, key) as
              | { cleanupMemoryPass?: () => Promise<void> }
              | undefined;
            return api?.cleanupMemoryPass?.();
          }, globalKey)
          .catch(() => undefined);
      }
    },
  );
}
