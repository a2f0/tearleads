/**
 * Pure step-regression detector for the nightly fixed-hardware probes history.
 * Compares the latest run against the immediately preceding non-null reading
 * for each metric independently, plus absolute failure alerts on the latest run.
 */

import {
  NIGHTLY_BROWSERS,
  NIGHTLY_LIVE_SITE_URLS,
  type NightlyEngineWorkerBrowser,
  type NightlyProbeName,
  type NightlyProbeRegression,
  type NightlyProbeRun,
} from "./nightlyProbesTypes";

const NIGHTLY_REGRESSION_THRESHOLDS = {
  wasmGzipWarnPct: 2,
  wasmGzipAlertPct: 5,
  wasmGzipWarnBytes: 20_000,
  wasmGzipAlertBytes: 50_000,
  engineWorkerLatencyWarnPct: 15,
  engineWorkerLatencyAlertPct: 30,
  liveSiteReadyWarnPct: 20,
  liveSiteReadyAlertPct: 40,
  liveSiteBytesWarnPct: 10,
  liveSiteBytesAlertPct: 25,
  canariesWarnPct: 10,
  canariesAlertPct: 25,
} as const;

interface StepRule {
  readonly probe: NightlyProbeName;
  readonly metric: string;
  readonly label: string;
  readonly unit: "bytes" | "ms" | "count";
  readonly warnPct: number;
  readonly alertPct: number;
  readonly warnAbs?: number;
  readonly alertAbs?: number;
  readonly pick: (run: NightlyProbeRun) => number | null;
}

function formatDeltaDetail(
  unit: "bytes" | "ms" | "count",
  delta: number,
  deltaPct: number | null,
): string {
  const pct = deltaPct === null ? "" : `+${deltaPct.toFixed(1)}%`;
  const abs =
    unit === "bytes"
      ? `+${(delta / 1_000).toFixed(1)} KB`
      : unit === "ms"
        ? `+${delta >= 10 ? delta.toFixed(1) : delta.toFixed(3)} ms`
        : `+${Math.round(delta)}`;
  return pct ? `${pct} (${abs})` : abs;
}

function findLatestAttemptedIndex(
  runs: readonly NightlyProbeRun[],
  probe: NightlyProbeName,
): number {
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const candidate = runs[i];
    if (candidate && candidate[probe].status !== "skipped") return i;
  }
  return -1;
}

function findPreviousReading(
  runs: readonly NightlyProbeRun[],
  currentIndex: number,
  pick: (run: NightlyProbeRun) => number | null,
): { readonly value: number; readonly date: string } | null {
  for (let i = currentIndex - 1; i >= 0; i -= 1) {
    const candidate = runs[i];
    if (!candidate) continue;
    const value = pick(candidate);
    if (value !== null) return { value, date: candidate.date };
  }
  return null;
}

function evaluateStepRule(
  runs: readonly NightlyProbeRun[],
  rule: StepRule,
): NightlyProbeRegression | null {
  const currentIndex = findLatestAttemptedIndex(runs, rule.probe);
  if (currentIndex < 0) return null;
  const currentRun = runs[currentIndex];
  if (!currentRun) return null;
  const current = rule.pick(currentRun);
  if (current === null) return null;
  const previous = findPreviousReading(runs, currentIndex, rule.pick);
  if (previous === null) return null;
  const delta = current - previous.value;
  if (delta <= 0) return null;
  const deltaPct = previous.value > 0 ? (delta / previous.value) * 100 : null;
  const eps = 1e-9;
  const hitWarn =
    (deltaPct !== null && deltaPct + eps >= rule.warnPct) ||
    (rule.warnAbs !== undefined && delta >= rule.warnAbs);
  if (!hitWarn) return null;
  const hitAlert =
    (deltaPct !== null && deltaPct + eps >= rule.alertPct) ||
    (rule.alertAbs !== undefined && delta >= rule.alertAbs);
  return {
    probe: rule.probe,
    metric: rule.metric,
    label: rule.label,
    severity: hitAlert ? "alert" : "warn",
    previous: previous.value,
    current,
    delta,
    deltaPct,
    unit: rule.unit,
    previousDate: previous.date,
    currentDate: currentRun.date,
    detail: formatDeltaDetail(rule.unit, delta, deltaPct),
  };
}

function buildBrowserRules(): StepRule[] {
  const T = NIGHTLY_REGRESSION_THRESHOLDS;
  const fields: ReadonlyArray<
    readonly [
      keyof Omit<
        NightlyEngineWorkerBrowser,
        "browser" | "wasmMemoryBytes" | "jsHeapBytes"
      >,
      string,
    ]
  > = [
    ["coldOpenMigrateMs", "cold open+migrate"],
    ["warmFtsMs", "warm FTS5"],
    ["warmCrdtMs", "warm CRDT"],
    ["warmPkMs", "warm PK"],
    ["writeTxMs", "write tx"],
  ];
  return NIGHTLY_BROWSERS.flatMap((browser) =>
    fields.map(([field, name]) => ({
      probe: "engineWorker" as const,
      metric: `engineWorker.${browser}.${field}`,
      label: `Engine worker ${browser} ${name}`,
      unit: "ms" as const,
      warnPct: T.engineWorkerLatencyWarnPct,
      alertPct: T.engineWorkerLatencyAlertPct,
      pick: (run: NightlyProbeRun) =>
        run.engineWorker.browsers.find((entry) => entry.browser === browser)?.[
          field
        ] ?? null,
    })),
  );
}

function buildSiteRules(): StepRule[] {
  const T = NIGHTLY_REGRESSION_THRESHOLDS;
  return NIGHTLY_LIVE_SITE_URLS.flatMap((url) => {
    const host = url.replace("https://", "");
    return [
      {
        probe: "liveSites" as const,
        metric: `liveSites.${host}.readyMedianMs`,
        label: `${host} ready median`,
        unit: "ms" as const,
        warnPct: T.liveSiteReadyWarnPct,
        alertPct: T.liveSiteReadyAlertPct,
        pick: (run: NightlyProbeRun) =>
          run.liveSites.sites.find((s) => s.url === url)?.readyMedianMs ?? null,
      },
      {
        probe: "liveSites" as const,
        metric: `liveSites.${host}.transferredBytes`,
        label: `${host} transferred bytes`,
        unit: "bytes" as const,
        warnPct: T.liveSiteBytesWarnPct,
        alertPct: T.liveSiteBytesAlertPct,
        pick: (run: NightlyProbeRun) =>
          run.liveSites.sites.find((s) => s.url === url)?.transferredBytes ??
          null,
      },
    ];
  });
}

function buildSizeAndCanaryRules(): StepRule[] {
  const T = NIGHTLY_REGRESSION_THRESHOLDS;
  const sizeRules: StepRule[] = (
    [
      [
        "wasmSize",
        "wasmSize.crypto.gzipBytes",
        "Crypto WASM gzip",
        (run: NightlyProbeRun) => run.wasmSize.crypto?.gzipBytes ?? null,
      ],
      [
        "wasmSize",
        "wasmSize.engine.gzipBytes",
        "Engine WASM gzip",
        (run: NightlyProbeRun) => run.wasmSize.engine?.gzipBytes ?? null,
      ],
      [
        "engineWorker",
        "engineWorker.bundleGzipBytes",
        "Engine worker bundle gzip",
        (run: NightlyProbeRun) => run.engineWorker.bundleGzipBytes,
      ],
    ] as const
  ).map(([probe, metric, label, pick]) => ({
    probe,
    metric,
    label,
    unit: "bytes" as const,
    warnPct: T.wasmGzipWarnPct,
    alertPct: T.wasmGzipAlertPct,
    warnAbs: T.wasmGzipWarnBytes,
    alertAbs: T.wasmGzipAlertBytes,
    pick,
  }));
  const canaryRules: StepRule[] = (
    [
      ["totalRequests", "Canaries total requests", "count"],
      ["totalRequestBytes", "Canaries request bytes", "bytes"],
      ["totalResponseBytes", "Canaries response bytes", "bytes"],
      ["totalStatements", "Canaries API statements", "count"],
    ] as const
  ).map(([field, label, unit]) => ({
    probe: "canaries",
    metric: `canaries.${field}`,
    label,
    unit,
    warnPct: T.canariesWarnPct,
    alertPct: T.canariesAlertPct,
    pick: (run) => (run.canaries.status === "ok" ? run.canaries[field] : null),
  }));
  return [...sizeRules, ...canaryRules];
}

const STEP_RULES: readonly StepRule[] = [
  ...buildSizeAndCanaryRules(),
  ...buildBrowserRules(),
  ...buildSiteRules(),
];

function findLatestInventoryBudgetRun(
  runs: readonly NightlyProbeRun[],
): NightlyProbeRun | undefined {
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const candidate = runs[i];
    if (
      candidate &&
      candidate.inventory.status !== "skipped" &&
      (candidate.inventory.canaryBudgetViolations !== null ||
        candidate.inventory.canaryBudgetsPassing !== null)
    ) {
      return candidate;
    }
  }
  return undefined;
}

function collectInventoryBudgetAlert(
  runs: readonly NightlyProbeRun[],
): NightlyProbeRegression | null {
  const run = findLatestInventoryBudgetRun(runs);
  if (!run) return null;
  const violations = run.inventory.canaryBudgetViolations;
  const hasViolations = violations !== null && violations > 0;
  if (!hasViolations && run.inventory.canaryBudgetsPassing !== false) {
    return null;
  }
  return {
    probe: "inventory",
    metric: "inventory.canaryBudgetViolations",
    label: "Inventory canary budgets",
    severity: "alert",
    previous: null,
    current: hasViolations ? violations : 1,
    delta: null,
    deltaPct: null,
    unit: "count",
    previousDate: null,
    currentDate: run.date,
    detail: hasViolations
      ? `${violations} budget ${violations === 1 ? "violation" : "violations"}`
      : "canary budgets failing",
  };
}

function collectCanaryFailureAlert(
  runs: readonly NightlyProbeRun[],
): NightlyProbeRegression | null {
  const idx = findLatestAttemptedIndex(runs, "canaries");
  const run = idx >= 0 ? runs[idx] : undefined;
  const failedPhases = run?.canaries.failedPhases ?? null;
  if (!run || failedPhases === null || failedPhases <= 0) return null;
  return {
    probe: "canaries",
    metric: "canaries.failedPhases",
    label: "Canaries failed phases",
    severity: "alert",
    previous: null,
    current: failedPhases,
    delta: null,
    deltaPct: null,
    unit: "count",
    previousDate: null,
    currentDate: run.date,
    detail: `${failedPhases} failed ${failedPhases === 1 ? "phase" : "phases"}`,
  };
}

function collectAbsoluteAlerts(
  runs: readonly NightlyProbeRun[],
): NightlyProbeRegression[] {
  return [
    collectInventoryBudgetAlert(runs),
    collectCanaryFailureAlert(runs),
  ].filter((alert): alert is NightlyProbeRegression => alert !== null);
}

/**
 * Compares each probe's latest non-skipped run against the immediately
 * preceding non-null reading for each metric independently, plus absolute
 * failure alerts (`inventory.canaryBudgetViolations > 0` or
 * `canaries.failedPhases > 0`), so `--probes` subset runs never hide open
 * alerts from other probes.
 */
export function detectNightlyRegressions(
  runs: readonly NightlyProbeRun[],
): NightlyProbeRegression[] {
  if (runs.length === 0) return [];
  const findings = collectAbsoluteAlerts(runs);
  for (const rule of STEP_RULES) {
    const finding = evaluateStepRule(runs, rule);
    if (finding) findings.push(finding);
  }
  return findings;
}
