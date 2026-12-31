/**
 * Subprocess execution with timeout isolation and live production site
 * cold-load measurement (`agent-tool perf measure` with Playwright utility-
 * world locator fallback for strict-CSP sites without `'unsafe-eval'`).
 */

import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import {
  extractJsonFromOutput,
  isCspEvalError,
} from "../src/probes/nightlyProbesCollectorLogic";
import {
  emptyLiveSiteResult,
  extractLiveSiteResult,
} from "../src/probes/nightlyProbesExtractors";
import type {
  NightlyLiveSiteResult,
  NightlyLiveSitesProbe,
  NightlyLiveSiteUrl,
} from "../src/probes/nightlyProbesTypes";

const LIVE_SITE_RUNS = 5;

const LIVE_SITE_SPECS: ReadonlyArray<{
  readonly url: NightlyLiveSiteUrl;
  readonly readyJs: string;
  readonly readySelector: string;
}> = [
  {
    url: "https://tearleads.com",
    readyJs:
      "Boolean(document.querySelector('.home-hero h1')) && document.readyState !== 'loading' && Array.from(document.querySelectorAll('.home-hero img')).slice(0, 1).every((img) => img.complete && img.naturalWidth > 0)",
    readySelector: ".home-hero h1",
  },
  {
    url: "https://app.tearleads.com",
    readyJs:
      "Boolean(document.querySelector('.pane:not(.pane-hidden), .routed-pane'))",
    readySelector: ".pane:not(.pane-hidden), .routed-pane",
  },
];

export interface SubprocessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

const STREAM_ABORT = Symbol("stream-abort");

async function readStreamWithAbort(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let output = "";
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<typeof STREAM_ABORT>((resolve) => {
    if (signal.aborted) {
      resolve(STREAM_ABORT);
      return;
    }
    onAbort = () => {
      void reader.cancel().catch(() => undefined);
      resolve(STREAM_ABORT);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    while (!signal.aborted) {
      const next = await Promise.race([reader.read(), aborted]);
      if (next === STREAM_ABORT || next.done) break;
      output += decoder.decode(next.value, { stream: true });
    }
    return output + decoder.decode();
  } catch {
    return output;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

function killProcessGroup(
  proc: { readonly pid: number; kill(signal?: NodeJS.Signals): void },
  signal: NodeJS.Signals,
): void {
  if (process.platform !== "win32" && proc.pid > 0) {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      // Fall back to signaling the direct child if the group already exited.
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // Ignore already-exited child.
  }
}

export async function runSubprocess(
  command: readonly string[],
  cwd: string,
  timeoutMs: number,
): Promise<SubprocessResult> {
  let timedOut = false;
  const abort = new AbortController();
  const proc = Bun.spawn([...command], {
    cwd,
    env: process.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: process.platform !== "win32",
  });
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveTimeout: ((code: number) => void) | undefined;
  const timeoutExit = new Promise<number>((resolve) => {
    resolveTimeout = resolve;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessGroup(proc, "SIGTERM");
    killTimer = setTimeout(() => {
      killProcessGroup(proc, "SIGKILL");
      abort.abort();
      resolveTimeout?.(-1);
    }, 1_000);
  }, timeoutMs);
  void proc.exited.finally(() => {
    if (timedOut) {
      killProcessGroup(proc, "SIGKILL");
      abort.abort();
    }
  });
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      Promise.race([proc.exited, timeoutExit]),
      readStreamWithAbort(proc.stdout, abort.signal),
      readStreamWithAbort(proc.stderr, abort.signal),
    ]);
    return { exitCode, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
    if (timedOut) killProcessGroup(proc, "SIGKILL");
  }
}

function resolvePlaywrightFromDir(repoRoot: string): string | null {
  const boundary = realpathSync(repoRoot);
  if (
    existsSync(join(boundary, "node_modules", "playwright", "package.json"))
  ) {
    return boundary;
  }
  const appWebPwTest = join(
    boundary,
    "packages",
    "app-web",
    "node_modules",
    "@playwright",
    "test",
  );
  if (existsSync(appWebPwTest)) {
    const realPkg = realpathSync(appWebPwTest);
    const parent = dirname(dirname(dirname(realPkg)));
    const rel = relative(boundary, parent);
    const withinRepo =
      rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
    if (
      withinRepo &&
      existsSync(join(parent, "node_modules", "playwright", "package.json"))
    ) {
      return parent;
    }
  }
  return null;
}

function summarizeSamples(samples: readonly number[]): {
  readonly median: number;
  readonly min: number;
  readonly max: number;
  readonly runs: number;
} {
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median =
    sorted.length % 2 === 1
      ? (sorted[mid] ?? 0)
      : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  return {
    median: Math.round(median),
    min: sorted[0] ?? 0,
    max: sorted.at(-1) ?? 0,
    runs: sorted.length,
  };
}

interface PlaywrightLocatorBrowser {
  newContext(opts: { viewport: { width: number; height: number } }): Promise<{
    newPage(): Promise<{
      goto(
        url: string,
        opts: { waitUntil: "commit"; timeout: number },
      ): Promise<unknown>;
      locator(selector: string): {
        first(): {
          waitFor(opts: { state: "visible"; timeout: number }): Promise<void>;
        };
      };
    }>;
    newCDPSession(page: unknown): Promise<{
      send(method: string, params?: Record<string, unknown>): Promise<unknown>;
      on(
        event: string,
        listener: (payload: Record<string, unknown>) => void,
      ): void;
    }>;
    close(): Promise<void>;
  }>;
  close(): Promise<void>;
}

interface TrackedReq {
  start: number;
  end?: number;
  bytes?: number;
}

function remainingBudgetMs(deadlineMs: number): number {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) {
    throw new Error("Live site measurement exceeded timeout budget");
  }
  return remaining;
}

async function measureOneLocatorRun(
  browser: PlaywrightLocatorBrowser,
  url: NightlyLiveSiteUrl,
  readySelector: string,
  deadlineMs: number,
): Promise<{ readonly readyMs: number; readonly requests: TrackedReq[] }> {
  const ctx = await browser.newContext({
    viewport: { width: 1600, height: 900 },
  });
  try {
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 40,
      downloadThroughput: 20 * 125_000,
      uploadThroughput: -1,
    });
    const reqs = new Map<string, TrackedReq>();
    cdp.on("Network.requestWillBeSent", (ev) => {
      const { requestId, timestamp } = ev;
      const id = String(requestId ?? "");
      const ts = typeof timestamp === "number" ? timestamp : 0;
      reqs.set(id, { start: reqs.get(id)?.start ?? ts });
    });
    cdp.on("Network.loadingFinished", (ev) => {
      const { requestId, timestamp, encodedDataLength } = ev;
      const req = reqs.get(String(requestId ?? ""));
      if (!req) return;
      if (typeof timestamp === "number") req.end = timestamp;
      if (typeof encodedDataLength === "number") {
        req.bytes = encodedDataLength;
      }
    });
    const started = performance.now();
    await page.goto(url, {
      waitUntil: "commit",
      timeout: remainingBudgetMs(deadlineMs),
    });
    await page
      .locator(readySelector)
      .first()
      .waitFor({
        state: "visible",
        timeout: remainingBudgetMs(deadlineMs),
      });
    return {
      readyMs: Math.round(performance.now() - started),
      requests: [...reqs.values()].map((item) => ({ ...item })),
    };
  } finally {
    await ctx.close();
  }
}

/**
 * Utility-world Playwright locator fallback for strict-CSP sites (`script-src`
 * without `'unsafe-eval'`) where `agent-tool perf measure`'s string
 * `waitForFunction` triggers CSP `EvalError`. Matches `agent-tool perf measure`
 * (`src/perf/browser.ts`) browser launch (`channel: "chrome"`,
 * `--ignore-gpu-blocklist`, `--enable-gpu`), viewport (1600x900), and first-run
 * CDP `Network.loadingFinished` `encodedDataLength` accounting under the same
 * total `--timeout-ms` deadline while respecting CSP.
 */
async function measureSiteWithLocatorFallback(
  url: NightlyLiveSiteUrl,
  readySelector: string,
  pwFromDir: string,
  timeoutMs: number,
): Promise<NightlyLiveSiteResult> {
  const deadlineMs = Date.now() + timeoutMs;
  const resolved = createRequire(join(pwFromDir, "package.json")).resolve(
    "playwright",
  );
  const mod = (await import(resolved)) as {
    chromium?: {
      launch(opts: Record<string, unknown>): Promise<PlaywrightLocatorBrowser>;
    };
    default?: {
      chromium?: {
        launch(
          opts: Record<string, unknown>,
        ): Promise<PlaywrightLocatorBrowser>;
      };
    };
  };
  const chromium = mod.chromium ?? mod.default?.chromium;
  if (!chromium) throw new Error("Playwright chromium export unavailable");
  const browser = await chromium.launch({
    channel: "chrome",
    args: ["--ignore-gpu-blocklist", "--enable-gpu"],
    timeout: remainingBudgetMs(deadlineMs),
  });
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  const hardTimeout = new Promise<never>((_, reject) => {
    hardTimer = setTimeout(() => {
      void browser.close().catch(() => undefined);
      reject(new Error("Live site measurement exceeded timeout budget"));
    }, remainingBudgetMs(deadlineMs));
  });
  try {
    const runAll = async (): Promise<NightlyLiveSiteResult> => {
      const samples: number[] = [];
      let firstReqs: TrackedReq[] | null = null;
      for (let run = 0; run < LIVE_SITE_RUNS; run += 1) {
        const one = await measureOneLocatorRun(
          browser,
          url,
          readySelector,
          deadlineMs,
        );
        samples.push(one.readyMs);
        firstReqs ??= one.requests;
      }
      const reqList = firstReqs ?? [];
      const origin =
        reqList.length > 0 ? Math.min(...reqList.map((r) => r.start)) : 0;
      const endTimes = reqList.flatMap((r) =>
        r.end === undefined ? [] : [r.end],
      );
      const networkDoneMs =
        reqList.length > 0
          ? Math.round((Math.max(origin, ...endTimes) - origin) * 1000)
          : 0;
      const summary = summarizeSamples(samples);
      return {
        url,
        readyMedianMs: summary.median,
        readyMinMs: summary.min,
        readyMaxMs: summary.max,
        requests: reqList.length,
        transferredBytes: reqList.reduce((sum, r) => sum + (r.bytes ?? 0), 0),
        networkDoneMs,
        runs: summary.runs,
      };
    };
    return await Promise.race([runAll(), hardTimeout]);
  } finally {
    if (hardTimer) clearTimeout(hardTimer);
    await browser.close().catch(() => undefined);
  }
}

export interface LiveSitesProbeDeps {
  readonly runSubprocess?: typeof runSubprocess;
  readonly resolvePlaywrightFromDir?: (repoRoot: string) => string | null;
  readonly measureSiteWithLocatorFallback?: (
    url: NightlyLiveSiteUrl,
    readySelector: string,
    pwFromDir: string,
    timeoutMs: number,
  ) => Promise<NightlyLiveSiteResult>;
  readonly now?: () => number;
}

async function measureOneLiveSite(
  spec: (typeof LIVE_SITE_SPECS)[number],
  repoRoot: string,
  pwFromDir: string,
  timeoutMs: number,
  deps: {
    readonly exec: typeof runSubprocess;
    readonly fallback: NonNullable<
      LiveSitesProbeDeps["measureSiteWithLocatorFallback"]
    >;
    readonly now: () => number;
  },
): Promise<{ readonly ok: boolean; readonly result: NightlyLiveSiteResult }> {
  const agentToolBin = join(repoRoot, "node_modules", ".bin", "agent-tool");
  const deadlineMs = deps.now() + timeoutMs;
  const cmd = [
    agentToolBin,
    "perf",
    "measure",
    spec.url,
    "--from",
    pwFromDir,
    "--ready",
    spec.readyJs,
    "--runs",
    String(LIVE_SITE_RUNS),
    "--json",
  ];
  try {
    const res = await deps.exec(cmd, repoRoot, timeoutMs);
    if (res.exitCode === 0 && !res.timedOut) {
      return {
        ok: true,
        result: extractLiveSiteResult(
          spec.url,
          extractJsonFromOutput(res.stdout),
        ),
      };
    }
    if (!res.timedOut && isCspEvalError(`${res.stderr}\n${res.stdout}`)) {
      const remainingMs = deadlineMs - deps.now();
      if (remainingMs > 0) {
        return {
          ok: true,
          result: await deps.fallback(
            spec.url,
            spec.readySelector,
            pwFromDir,
            remainingMs,
          ),
        };
      }
    }
  } catch {
    // Fall through to soft-failed empty site reading.
  }
  return { ok: false, result: emptyLiveSiteResult(spec.url) };
}

export async function collectLiveSitesProbe(
  repoRoot: string,
  timeoutMs: number,
  deps: LiveSitesProbeDeps = {},
): Promise<NightlyLiveSitesProbe> {
  const resolvePw = deps.resolvePlaywrightFromDir ?? resolvePlaywrightFromDir;
  const pwFromDir = resolvePw(repoRoot);
  if (!pwFromDir) {
    return {
      status: "failed",
      sites: LIVE_SITE_SPECS.map((spec) => emptyLiveSiteResult(spec.url)),
    };
  }
  const resolved = {
    exec: deps.runSubprocess ?? runSubprocess,
    fallback:
      deps.measureSiteWithLocatorFallback ?? measureSiteWithLocatorFallback,
    now: deps.now ?? Date.now,
  };
  const sites: NightlyLiveSiteResult[] = [];
  let allOk = true;
  for (const spec of LIVE_SITE_SPECS) {
    const measured = await measureOneLiveSite(
      spec,
      repoRoot,
      pwFromDir,
      timeoutMs,
      resolved,
    );
    if (!measured.ok) allOk = false;
    sites.push(measured.result);
  }
  return { status: allOk ? "ok" : "failed", sites };
}
