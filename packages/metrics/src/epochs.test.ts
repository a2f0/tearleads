import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { METRIC_SPECS } from "./epochDescriptors";
import {
  computeStepDelta,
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
});
