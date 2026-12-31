import { describe, expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertNightlyProbesFresh,
  detectNightlyRegressions,
  loadNightlyProbes,
  loadOptionalNightlyProbes,
  parseNightlyProbesHistory,
} from "./nightlyProbes";
import type {
  NightlyProbeRun,
  NightlyProbesHistory,
} from "./nightlyProbesTypes";
import {
  nightlyProbesSubtitleClause,
  renderNightlyProbesSection,
} from "./nightlyProbesView";

const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixturePath = resolve(srcDir, "fixtures/nightlyProbes.json");

function cloneHistory(history: NightlyProbesHistory): NightlyProbesHistory {
  return JSON.parse(JSON.stringify(history)) as NightlyProbesHistory;
}

describe("nightly-probes closed-schema loader", () => {
  test("parses v1 fixture, accepts empty runs, and validates freshness", async () => {
    const history = await loadNightlyProbes(fixturePath);
    expect(history.schemaVersion).toBe(1);
    expect(history.repo).toBe("a2f0/tearleads");
    expect(history.hardware.cpuModel).toBe("Apple M2 Pro");
    expect(history.runs).toHaveLength(3);

    const empty = parseNightlyProbesHistory({ ...history, runs: [] });
    expect(empty.runs).toEqual([]);

    expect(() =>
      assertNightlyProbesFresh(
        history,
        36,
        Date.parse("2026-12-22T00:00:00.000Z"),
      ),
    ).not.toThrow();
    expect(() =>
      assertNightlyProbesFresh(
        history,
        6,
        Date.parse("2026-12-22T00:00:00.000Z"),
      ),
    ).toThrow(/stale/);
    expect(() =>
      assertNightlyProbesFresh(
        history,
        36,
        Date.parse("2026-12-20T00:00:00.000Z"),
      ),
    ).toThrow(/in the future/);

    expect(await loadOptionalNightlyProbes(undefined)).toBeUndefined();
    expect(
      await loadOptionalNightlyProbes(
        fixturePath,
        "36",
        Date.parse("2026-12-22T00:00:00.000Z"),
      ),
    ).toEqual(history);
    await expect(
      loadOptionalNightlyProbes(
        fixturePath,
        "6",
        Date.parse("2026-12-22T00:00:00.000Z"),
      ),
    ).rejects.toThrow(/stale/);
  });

  test("rejects extra/missing keys, unsafe hardware/crates, ordering, and range invariants", async () => {
    const history = await loadNightlyProbes(fixturePath);
    const firstRun = history.runs[0];
    if (!firstRun) throw new Error("expected run in fixture");

    expect(() =>
      parseNightlyProbesHistory({ ...history, extraField: true }),
    ).toThrow(/Unexpected field 'root.extraField'/);

    const { hardware: _omitHw, ...withoutHw } = history;
    expect(() => parseNightlyProbesHistory(withoutHw)).toThrow(
      /Missing field 'root.hardware'/,
    );
    expect(() =>
      parseNightlyProbesHistory({ ...history, schemaVersion: 2 }),
    ).toThrow(/Unsupported nightly probes schemaVersion/);
    expect(() =>
      parseNightlyProbesHistory({ ...history, repo: "a2f0/other" }),
    ).toThrow(/not an allowed public repo/);
    expect(() =>
      parseNightlyProbesHistory({
        ...history,
        hardware: { ...history.hardware, cpuModel: "user@macbook.local" },
      }),
    ).toThrow(/Invalid sanitized cpuModel/);
    expect(() =>
      parseNightlyProbesHistory({
        ...history,
        hardware: { ...history.hardware, cpuModel: "/Users/alice/host" },
      }),
    ).toThrow(/Invalid sanitized cpuModel/);
    expect(() =>
      parseNightlyProbesHistory({
        ...history,
        hardware: { ...history.hardware, cpuModel: "A".repeat(81) },
      }),
    ).toThrow(/Invalid sanitized cpuModel/);
    expect(() =>
      parseNightlyProbesHistory({
        ...history,
        runs: [...history.runs].reverse(),
      }),
    ).toThrow(/strictly ascending/);
    expect(() =>
      parseNightlyProbesHistory({
        ...history,
        runs: [{ ...firstRun, date: "2026-12-20" }],
      }),
    ).toThrow(/does not match recordedAt UTC date/);
    expect(() =>
      parseNightlyProbesHistory({
        ...history,
        runs: [{ ...firstRun, revision: "abc123" }],
      }),
    ).toThrow(/40-char lowercase hex SHA/);
    expect(() =>
      parseNightlyProbesHistory({
        ...history,
        runs: [{ ...firstRun, wasmSize: { ...firstRun.wasmSize, extra: 1 } }],
      }),
    ).toThrow(/Unexpected field 'runs\[0\]\.wasmSize\.extra'/);

    const nineCrates = Array.from({ length: 9 }, (_, i) => ({
      crate: `crate_${i}`,
      bytes: 100,
    }));
    expect(() =>
      parseNightlyProbesHistory({
        ...history,
        runs: [
          {
            ...firstRun,
            wasmSize: {
              ...firstRun.wasmSize,
              crypto: {
                rawBytes: 1000,
                gzipBytes: 500,
                topCrates: nineCrates,
              },
            },
          },
        ],
      }),
    ).toThrow(/at most 8/);
    expect(() =>
      parseNightlyProbesHistory({
        ...history,
        runs: [
          {
            ...firstRun,
            wasmSize: {
              ...firstRun.wasmSize,
              crypto: {
                rawBytes: 1000,
                gzipBytes: 500,
                topCrates: [{ crate: "/Users/dev/secret", bytes: 100 }],
              },
            },
          },
        ],
      }),
    ).toThrow(/Invalid crate name/);

    const firstBrowser = firstRun.engineWorker.browsers[0];
    if (!firstBrowser) throw new Error("expected browser");
    expect(() =>
      parseNightlyProbesHistory({
        ...history,
        runs: [
          {
            ...firstRun,
            engineWorker: {
              ...firstRun.engineWorker,
              browsers: [firstBrowser, firstBrowser],
            },
          },
        ],
      }),
    ).toThrow(/Duplicate browser/);

    const firstSite = firstRun.liveSites.sites[0];
    if (!firstSite) throw new Error("expected site");
    expect(() =>
      parseNightlyProbesHistory({
        ...history,
        runs: [
          {
            ...firstRun,
            liveSites: {
              ...firstRun.liveSites,
              sites: [{ ...firstSite, url: "https://evil.example" as never }],
            },
          },
        ],
      }),
    ).toThrow(/Invalid url/);
    expect(() =>
      parseNightlyProbesHistory({
        ...history,
        runs: [
          {
            ...firstRun,
            liveSites: {
              ...firstRun.liveSites,
              sites: [{ ...firstSite, readyMinMs: 900, readyMedianMs: 600 }],
            },
          },
        ],
      }),
    ).toThrow(/readyMinMs exceeds readyMedianMs/);
    expect(() =>
      parseNightlyProbesHistory({
        ...history,
        runs: [
          {
            ...firstRun,
            inventory: {
              ...firstRun.inventory,
              canaryBudgetsPassing: "yes" as never,
            },
          },
        ],
      }),
    ).toThrow(/Expected boolean or null/);
  });
});

describe("detectNightlyRegressions", () => {
  test("reports zero regressions on clean fixture and handles improvements/empty", async () => {
    const history = await loadNightlyProbes(fixturePath);
    expect(detectNightlyRegressions([])).toEqual([]);
    expect(detectNightlyRegressions(history.runs)).toEqual([]);

    // Improvements (lower sizes/latencies/requests) must never flag.
    const latest = history.runs[2];
    const prev = history.runs[0];
    if (!latest || !prev) throw new Error("expected runs");
    const improved: NightlyProbeRun = {
      ...latest,
      wasmSize: {
        status: "ok",
        crypto: { rawBytes: 1_000_000, gzipBytes: 380_000, topCrates: [] },
        engine: { rawBytes: 6_000_000, gzipBytes: 2_000_000, topCrates: [] },
      },
    };
    expect(detectNightlyRegressions([prev, improved])).toEqual([]);
  });

  test("flags every threshold independently and looks back past skipped/null intermediate runs", async () => {
    const history = cloneHistory(await loadNightlyProbes(fixturePath));
    const run0 = history.runs[0];
    const run1Skipped = history.runs[1];
    const run2 = history.runs[2];
    if (!run0 || !run1Skipped || !run2) throw new Error("expected 3 runs");

    // Trigger WASM crypto (+2.1% -> warn), WASM engine (+25 KB -> warn even < 2%),
    // engineWorker bundle (+60 KB -> alert), chromium coldOpenMigrateMs (+20% -> warn)
    // across run1Skipped (which skipped engineWorker!), tearleads.com readyMedianMs (+25% -> warn),
    // app.tearleads.com transferredBytes (+15% -> warn), inventory violations=2 (alert),
    // canaries failedPhases=1 (alert), and canaries totalRequests/totalStatements (+12% -> warn).
    const regressed: NightlyProbeRun = {
      ...run2,
      wasmSize: {
        status: "ok",
        crypto: {
          rawBytes: 1_270_000,
          gzipBytes: 429_800, // vs run1Skipped 421_000: +2.09%
          topCrates: [],
        },
        engine: {
          rawBytes: 7_090_000,
          gzipBytes: 2_411_000, // vs run1Skipped 2_386_000: +25 KB (+1.05%, hits +20 KB)
          topCrates: [],
        },
      },
      engineWorker: {
        status: "ok",
        bundleGzipBytes: 3_060_000, // vs run0 3_000_000 (skipping run1): +60 KB (+2%) -> alert
        browsers: [
          {
            browser: "chromium",
            coldOpenMigrateMs: 192, // vs run0 160: +20% -> warn
            warmFtsMs: 0.8,
            warmCrdtMs: 0.16,
            warmPkMs: 0.11, // vs run0 0.08: +37.5% -> alert
            writeTxMs: 15.0,
            wasmMemoryBytes: 10_289_152,
            jsHeapBytes: 4_010_000,
          },
        ],
      },
      liveSites: {
        status: "ok",
        sites: [
          {
            url: "https://tearleads.com",
            readyMedianMs: 795, // vs run1Skipped 635: +25.2% -> warn
            readyMinMs: 700,
            readyMaxMs: 850,
            requests: 14,
            transferredBytes: 312_000,
            networkDoneMs: 780,
            runs: 5,
          },
          {
            url: "https://app.tearleads.com",
            readyMedianMs: 1800,
            readyMinMs: 1700,
            readyMaxMs: 1900,
            requests: 5,
            transferredBytes: 2_545_000, // vs run1Skipped 2_210_000: +15.2% -> warn
            networkDoneMs: 1750,
            runs: 5,
          },
        ],
      },
      inventory: {
        ...run2.inventory,
        canaryBudgetsPassing: false,
        canaryBudgetViolations: 2,
      },
      canaries: {
        status: "ok",
        passedPhases: 12,
        failedPhases: 0,
        totalRequests: 157, // vs run0 140 (skipping failed run1): +12.1% -> warn
        totalRequestBytes: 48_000, // vs run0 42_000: +14.3% -> warn
        totalResponseBytes: 240_000, // vs run0 185_000: +29.7% -> alert
        totalStatements: 360, // vs run0 320: +12.5% -> warn
        totalWallMs: 19_000,
      },
    };

    const findings = detectNightlyRegressions([run0, run1Skipped, regressed]);
    const byMetric = new Map(findings.map((f) => [f.metric, f]));

    expect(byMetric.get("inventory.canaryBudgetViolations")?.severity).toBe(
      "alert",
    );
    expect(byMetric.get("wasmSize.crypto.gzipBytes")?.severity).toBe("warn");
    expect(byMetric.get("wasmSize.engine.gzipBytes")?.severity).toBe("warn");
    expect(byMetric.get("engineWorker.bundleGzipBytes")?.severity).toBe(
      "alert",
    );
    expect(byMetric.get("engineWorker.bundleGzipBytes")?.previousDate).toBe(
      "2026-12-19",
    );
    expect(
      byMetric.get("engineWorker.chromium.coldOpenMigrateMs")?.severity,
    ).toBe("warn");
    expect(byMetric.get("engineWorker.chromium.warmPkMs")?.severity).toBe(
      "alert",
    );
    expect(
      byMetric.get("liveSites.tearleads.com.readyMedianMs")?.severity,
    ).toBe("warn");
    expect(
      byMetric.get("liveSites.app.tearleads.com.transferredBytes")?.severity,
    ).toBe("warn");
    expect(byMetric.get("canaries.totalRequests")?.previousDate).toBe(
      "2026-12-19",
    );
    expect(byMetric.get("canaries.totalRequestBytes")?.severity).toBe("warn");
    expect(byMetric.get("canaries.totalResponseBytes")?.severity).toBe("alert");
    expect(byMetric.get("canaries.totalStatements")?.severity).toBe("warn");

    // Single failed-canary run triggers both absolute alerts, never step deltas.
    const failedLatest: NightlyProbeRun = {
      ...regressed,
      canaries: { ...regressed.canaries, status: "failed", failedPhases: 1 },
    };
    const single = detectNightlyRegressions([failedLatest]);
    expect(single.map((f) => f.metric)).toEqual([
      "inventory.canaryBudgetViolations",
      "canaries.failedPhases",
    ]);
  });
});

describe("renderNightlyProbesSection", () => {
  test("renders clean watch panel, regression alerts, and empty state without fetch()", async () => {
    const history = await loadNightlyProbes(fixturePath);
    const html = renderNightlyProbesSection(history);
    const expectedIds = [
      "nightly-probes",
      "nightly-probes-meta",
      "nightly-probes-alerts",
      "nightly-probes-wasm",
      "nightly-probes-chart-wasm",
      "nightly-probes-wasm-crypto-crates",
      "nightly-probes-wasm-engine-crates",
      "nightly-probes-engine-worker",
      "nightly-probes-chart-engine-worker",
      "nightly-probes-engine-worker-table",
      "nightly-probes-live-sites",
      "nightly-probes-chart-live-sites",
      "nightly-probes-live-sites-table",
      "nightly-probes-inventory",
      "nightly-probes-history",
    ];
    expect(expectedIds.every((id) => html.includes(`id="${id}"`))).toBe(true);
    expect(html).toContain("Automated Nightly Watch · Fixed Hardware");
    expect(html).toContain("No regressions detected");
    expect(html).toContain("Apple M2 Pro");
    expect(html).not.toContain("fetch(");
    expect(nightlyProbesSubtitleClause(history)).toContain(
      "3 nightly hardware probe runs",
    );

    const lastRun = history.runs[2];
    if (!lastRun) throw new Error("expected latest run");
    const alerting = parseNightlyProbesHistory({
      ...history,
      runs: [
        ...history.runs.slice(0, 2),
        {
          ...lastRun,
          canaries: { ...lastRun.canaries, status: "failed", failedPhases: 2 },
        },
      ],
    });
    const alertHtml = renderNightlyProbesSection(alerting);
    expect(alertHtml).not.toContain("No regressions detected");
    expect(alertHtml).toContain(
      'data-regression-metric="canaries.failedPhases"',
    );
    expect(alertHtml).toContain("2 failed phases");
    expect(nightlyProbesSubtitleClause(alerting)).toContain(
      "1 step regression",
    );

    const emptyHtml = renderNightlyProbesSection({ ...history, runs: [] });
    expect(emptyHtml).toContain("No nightly probe runs recorded yet");

    const partialHtml = renderNightlyProbesSection({
      ...history,
      runs: [
        {
          ...lastRun,
          wasmSize: {
            status: "failed",
            crypto: lastRun.wasmSize.crypto,
            engine: null,
          },
          engineWorker: {
            status: "failed",
            bundleGzipBytes: lastRun.engineWorker.bundleGzipBytes,
            browsers: lastRun.engineWorker.browsers.slice(0, 1),
          },
          liveSites: {
            status: "failed",
            sites: lastRun.liveSites.sites.slice(0, 1),
          },
          canaries: {
            ...lastRun.canaries,
            status: "failed",
            failedPhases: 1,
            totalRequests: null,
          },
        },
      ],
    });
    expect(partialHtml).not.toContain("cb-line-secondary");
    expect(partialHtml).not.toContain("0 (1 fail)");
    expect(partialHtml).toContain("Failed probes: wasmSize");

    const quietFailHtml = renderNightlyProbesSection({
      ...history,
      runs: [
        {
          ...lastRun,
          status: "partial",
          wasmSize: { status: "failed", crypto: null, engine: null },
        },
      ],
    });
    expect(quietFailHtml).not.toContain("No regressions detected");
    expect(quietFailHtml).toContain("Probe failures (wasmSize)");
  });
});
