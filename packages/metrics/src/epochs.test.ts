import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { METRIC_SPECS } from "./epochDescriptors";
import { fieldNum, largestHydrationRow } from "./epochMetricHelpers";
import { sharedHydrationPair } from "./epochPairPickers";
import {
  computeCheckpointDelta,
  computeStepDelta,
  type EpochCheckpoint,
  loadEpochLedger,
  summarizeMetricSpan,
} from "./epochs";

const srcDir = dirname(fileURLToPath(import.meta.url));
const resultsDir = resolve(srcDir, "..", "..", "performance", "results");
const perfEpochSrcDir = resolve(
  srcDir,
  "..",
  "..",
  "performance",
  "src",
  "epoch",
);

describe("epochs", () => {
  test("classifies lower-is-better and neutral step deltas", () => {
    const bigImprovement = computeStepDelta(100, 60, "lower-is-better", 0.5);
    expect(bigImprovement.verdict).toBe("improved");
    expect(bigImprovement.level).toBe(4);

    const regression = computeStepDelta(100, 118, "lower-is-better", 0.5);
    expect(regression.verdict).toBe("regressed");
    expect(regression.level).toBe(-3);

    const noise = computeStepDelta(1000, 1003, "lower-is-better", 0.5);
    expect(noise.verdict).toBe("unchanged");
    expect(noise.level).toBe(0);

    const neutral = computeStepDelta(58, 60, "neutral", 0);
    expect(neutral.verdict).toBe("changed");
    expect(neutral.level).toBe(0);

    const missing = computeStepDelta(100, undefined, "lower-is-better", 0);
    expect(missing.verdict).toBe("missing");

    const base = computeStepDelta(undefined, 100, "lower-is-better", 0);
    expect(base.verdict).toBe("baseline");
  });

  test("loads the committed performance epoch ledger cleanly", async () => {
    const ledger = await loadEpochLedger(resultsDir);
    expect(ledger.epochs.length).toBeGreaterThanOrEqual(3);
    expect(ledger.checkpoints.length).toBeGreaterThanOrEqual(15);

    const latestEpoch = ledger.epochs.at(-1);
    expect(latestEpoch).toBeDefined();
    if (!latestEpoch) return;

    // Every canonical metric descriptor should extract cleanly from the latest epoch.
    for (const spec of METRIC_SPECS) {
      expect(
        latestEpoch.checkpoints.some((cp) => cp.values[spec.key] !== undefined),
      ).toBe(true);
    }
    const latest = ledger.checkpoints.at(-1);
    expect(latest?.topApiRoutes.length).toBeGreaterThan(0);
    expect(latest?.topClientQueries.length).toBeGreaterThan(0);

    const requestsSpec = METRIC_SPECS.find(
      (spec) => spec.key === "canaries.requests",
    );
    expect(requestsSpec).toBeDefined();
    if (!requestsSpec) return;
    const span = summarizeMetricSpan(requestsSpec, ledger.checkpoints);
    expect(span.first).toBeDefined();
    expect(span.last).toBeDefined();
    expect(span.points.length).toBe(ledger.checkpoints.length);
  });

  test("stays in sync with every canonical metric key, direction, and noise threshold in packages/performance", async () => {
    const [coreSource, probeSource] = await Promise.all([
      readFile(resolve(perfEpochSrcDir, "descriptors.ts"), "utf8"),
      readFile(resolve(perfEpochSrcDir, "probeDescriptors.ts"), "utf8"),
    ]);
    const combined = `${coreSource}\n${probeSource}`;
    const perfEntries = [
      ...combined.matchAll(
        /key:\s*"([^"]+)"[\s\S]*?direction:\s*"([^"]+)"[\s\S]*?noiseThresholdPct:\s*([0-9.]+)/gu,
      ),
    ]
      .map((match) => ({
        key: match[1] ?? "",
        direction: match[2] ?? "",
        noiseThresholdPct: Number(match[3]),
      }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const metricsEntries: {
      key: string;
      direction: string;
      noiseThresholdPct: number;
    }[] = METRIC_SPECS.map((spec) => ({
      key: spec.key,
      direction: spec.direction,
      noiseThresholdPct: spec.noiseThresholdPct,
    })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    expect(metricsEntries).toEqual(perfEntries);
  });

  test("uses like-for-like pickPair when canary sets change and resets across epoch boundaries", () => {
    const requestsSpec = METRIC_SPECS.find(
      (spec) => spec.key === "canaries.requests",
    );
    expect(requestsSpec).toBeDefined();
    if (!requestsSpec) return;

    const makeCp = (
      epoch: number,
      id: string,
      canaries: Record<string, unknown>,
      totalRequests: number,
    ): EpochCheckpoint => ({
      key: `e${epoch}/${id}`,
      epoch,
      id,
      seq: 0,
      shortName: `E${epoch}·${id}`,
      label: id,
      kind: "checkpoint",
      recordedAt: "2026-12-01T00:00:00.000Z",
      revision: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      issues: [],
      values: { "canaries.requests": totalRequests },
      rawSnapshot: { canaries },
      topApiRoutes: [],
      topClientQueries: [],
    });

    const before = makeCp(
      4,
      "001",
      {
        canaryCount: 2,
        requests: 100,
        byCanary: [
          { canary: "a", requests: 60 },
          { canary: "b", requests: 40 },
        ],
      },
      100,
    );
    // Adds a third canary "c" (total rises 100 -> 130), while shared canaries a+b improve 100 -> 80!
    const afterAdded = makeCp(
      4,
      "002",
      {
        canaryCount: 3,
        requests: 130,
        byCanary: [
          { canary: "a", requests: 50 },
          { canary: "b", requests: 30 },
          { canary: "c", requests: 50 },
        ],
      },
      130,
    );
    const step = computeCheckpointDelta(requestsSpec, before, afterAdded);
    expect(step.before).toBe(100);
    expect(step.after).toBe(80);
    expect(step.verdict).toBe("improved");

    // Epoch boundary must reset to baseline rather than comparing across epochs.
    const nextEpochBase = makeCp(
      5,
      "000-baseline",
      {
        canaryCount: 2,
        requests: 200,
        byCanary: [
          { canary: "a", requests: 120 },
          { canary: "b", requests: 80 },
        ],
      },
      200,
    );
    const crossEpoch = computeCheckpointDelta(
      requestsSpec,
      before,
      nextEpochBase,
    );
    expect(crossEpoch.verdict).toBe("baseline");
  });

  test("ignores documents > 0 rows on folder hydration descriptors and matches fanout and latency", () => {
    const before = {
      hydration: [
        {
          folders: 54,
          documents: 0,
          fanout: 10,
          latencyMs: 300,
          medianRequests: 179,
        },
      ],
    };
    const after = {
      hydration: [
        {
          folders: 54,
          documents: 0,
          fanout: 10,
          latencyMs: 300,
          medianRequests: 20.5,
        },
        {
          folders: 54,
          documents: 108,
          fanout: 10,
          latencyMs: 300,
          medianRequests: 999,
        },
      ],
    };
    expect(fieldNum(largestHydrationRow(after), "medianRequests")).toBe(20.5);
    expect(sharedHydrationPair(before, after, "medianRequests")).toEqual([
      179, 20.5,
    ]);
    expect(
      sharedHydrationPair(
        before,
        {
          hydration: [
            {
              folders: 54,
              documents: 0,
              fanout: 10,
              latencyMs: 0,
              medianRequests: 20.5,
            },
          ],
        },
        "medianRequests",
      ),
    ).toBeUndefined();
  });
});
