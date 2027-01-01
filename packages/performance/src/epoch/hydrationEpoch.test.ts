import { describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runEpochCommand } from "./command";
import { useEpochTempDir, writeSamplePlansReport } from "./epochTestFixtures";

const makeTempDir = useEpochTempDir("tearleads-epoch-hyd-");

function writeSamplePlans(path: string): Promise<void> {
  return writeSamplePlansReport(path, {
    sortQueries: 1,
    includePlans: true,
    warnings: [{ kind: "Sort" }],
  });
}

function writeHydration(
  path: string,
  requests: number,
  totalMs: number,
  latencyMs: number,
  extraSummary: readonly Record<string, unknown>[] = [],
): Promise<void> {
  return writeFile(
    path,
    JSON.stringify({
      scenario: "cold-folder-hydration",
      status: "complete",
      revision: "a".repeat(40),
      dirty: false,
      options: { folders: [54], fanout: 10, samples: 2, latencyMs },
      summary: [
        {
          folders: 54,
          documents: 0,
          medianRequests: requests,
          medianSerialRequests: Math.ceil(requests / 3),
          medianTotalMs: totalMs,
          medianListMs: 1000,
          medianMetadataMs: 2000,
          medianResponseBytes: 500_000,
          medianStatements: requests * 10,
          medianPgBytesReturned: 2_000_000,
          medianLocalStatements: 3000,
        },
        ...extraSummary,
      ],
      measurements: [],
    }),
  );
}

describe("hydration epoch snapshots", () => {
  test("round-trips hydration snapshots, ignores documents > 0 on folder descriptors, and compares matching latency tiers", async () => {
    const dir = await makeTempDir();
    const resultsDir = join(dir, "results");
    const plans0 = join(dir, "plans-0.json");
    const hydBase = join(dir, "hyd-base.json");
    const hydFast = join(dir, "hyd-fast.json");
    const hydOtherLatency = join(dir, "hyd-0ms.json");
    await Promise.all([
      writeSamplePlans(plans0),
      writeHydration(hydBase, 179, 24_200, 300),
      writeHydration(hydFast, 20, 4_200, 300, [
        {
          folders: 54,
          documents: 108,
          medianRequests: 999,
          medianSerialRequests: 50,
          medianTotalMs: 50_000,
          medianListMs: 1000,
          medianMetadataMs: 49_000,
          medianResponseBytes: 9_000_000,
          medianStatements: 9999,
          medianPgBytesReturned: 9_000_000,
          medianLocalStatements: 9999,
        },
      ]),
      writeHydration(hydOtherLatency, 20, 400, 0),
    ]);

    const host = { repoRoot: dir, resultsDir, print: () => undefined };
    await runEpochCommand(
      [
        "record",
        "--epoch",
        "3",
        "--id",
        "000-final",
        "--kind",
        "final",
        "--label",
        "Epoch 3 end",
        "--plans",
        plans0,
      ],
      host,
    );
    await runEpochCommand(
      [
        "record",
        "--epoch",
        "4",
        "--id",
        "000-baseline",
        "--kind",
        "baseline",
        "--label",
        "Base",
        "--hydration",
        hydBase,
      ],
      host,
    );
    await runEpochCommand(
      [
        "record",
        "--epoch",
        "4",
        "--id",
        "001-batched",
        "--label",
        "Batched",
        "--hydration",
        hydFast,
      ],
      host,
    );

    const trends = await readFile(
      join(resultsDir, "epoch-4/TRENDS.md"),
      "utf8",
    );
    expect(trends).toContain("## Latest Cold Hydration Scaling");
    expect(trends).toContain("| 54 | 0 | 300 | 20 |");

    const crossOut: string[] = [];
    await runEpochCommand(
      ["analyze", "--from-epoch", "3", "--to-epoch", "4", "--json"],
      { ...host, print: (line) => crossOut.push(line) },
    );
    const cross = JSON.parse(crossOut.join("\n"));
    expect(
      cross.metrics.some(
        (m: { dimension: string }) => m.dimension === "Hydration",
      ),
    ).toBe(false);

    const sameLatencyOut: string[] = [];
    await runEpochCommand(["analyze", "--epoch", "4", "--json"], {
      ...host,
      print: (line) => sameLatencyOut.push(line),
    });
    const sameLatency = JSON.parse(sameLatencyOut.join("\n"));
    const reqDelta = sameLatency.improvements.find(
      (m: { key: string }) => m.key === "hydration.coldPull.requests",
    );
    expect(reqDelta?.after).toBe(20);

    await runEpochCommand(
      [
        "record",
        "--epoch",
        "4",
        "--id",
        "002-no-latency",
        "--label",
        "Zero latency",
        "--hydration",
        hydOtherLatency,
      ],
      host,
    );
    const diffLatencyOut: string[] = [];
    await runEpochCommand(
      [
        "analyze",
        "--epoch",
        "4",
        "--from",
        "001-batched",
        "--to",
        "002-no-latency",
        "--json",
      ],
      { ...host, print: (line) => diffLatencyOut.push(line) },
    );
    const diffLatency = JSON.parse(diffLatencyOut.join("\n"));
    expect(diffLatency.metrics).toEqual([]);
  });
});
