import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEpochCommand } from "./command";
import { epochUsage } from "./options";
import type { EpochManifest } from "./schema";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tearleads-epoch-cmd-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function writeSamplePlans(
  sortQueries: number,
  path: string,
  revision = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  dirty = false,
): Promise<void> {
  return writeFile(
    path,
    JSON.stringify({
      scenario: "postgres-query-plans",
      revision,
      dirty,
      summary: {
        inspected: 25,
        planned: 23,
        skipped: 2,
        seqScanQueries: 0,
        sortQueries,
        plans:
          sortQueries > 0
            ? [
                {
                  sql: "select * from t order by x",
                  count: 100,
                  status: "planned",
                  nodeTypes: ["Sort"],
                  warnings: [{ kind: "Sort" }, { kind: "Materialize" }],
                },
              ]
            : [],
      },
    }),
  );
}

describe("runEpochCommand", () => {
  test("prints usage on --help", async () => {
    const out: string[] = [];
    const code = await runEpochCommand(["--help"], {
      repoRoot: await makeTempDir(),
      resultsDir: await makeTempDir(),
      print: (line) => out.push(line),
    });
    expect(code).toBe(0);
    expect(out.join("\n")).toBe(epochUsage);
  });

  test("records, updates in-place, renders, and rejects corrupt manifests", async () => {
    const dir = await makeTempDir();
    const resultsDir = join(dir, "results");
    const plans0 = join(dir, "plans-0.json");
    const plans1 = join(dir, "plans-1.json");
    const plans2 = join(dir, "plans-2.json");
    await Promise.all([
      writeSamplePlans(3, plans0),
      writeSamplePlans(1, plans1),
      writeSamplePlans(0, plans2),
    ]);

    const out: string[] = [];
    const host = {
      repoRoot: dir,
      resultsDir,
      print: (line: string) => out.push(line),
    };
    expect(
      await runEpochCommand(
        [
          "record",
          "--id",
          "000-baseline",
          "--label",
          "Base",
          "--kind",
          "baseline",
          "--plans",
          plans0,
        ],
        host,
      ),
    ).toBe(0);
    expect(
      await runEpochCommand(
        ["record", "--id", "001-mid", "--label", "Mid", "--plans", plans1],
        host,
      ),
    ).toBe(0);
    expect(
      await runEpochCommand(
        ["record", "--id", "002-end", "--label", "End", "--plans", plans2],
        host,
      ),
    ).toBe(0);

    // Re-recording 001-mid compares 000-baseline -> 001-mid, not 001-mid -> 002-end.
    const updateOut: string[] = [];
    expect(
      await runEpochCommand(
        [
          "record",
          "--id",
          "001-mid",
          "--label",
          "Mid updated",
          "--plans",
          plans1,
        ],
        { ...host, print: (line) => updateOut.push(line) },
      ),
    ).toBe(0);
    expect(updateOut.join("\n")).toContain("`000-baseline` -> `001-mid`");

    const renderOut: string[] = [];
    expect(
      await runEpochCommand(["render"], {
        ...host,
        print: (line) => renderOut.push(line),
      }),
    ).toBe(0);
    expect(renderOut.join("\n")).toContain("3 snapshots");

    const manifest = JSON.parse(
      await readFile(join(resultsDir, "epoch-2/manifest.json"), "utf8"),
    ) as EpochManifest;
    expect(manifest.entries.map((e) => e.id)).toEqual([
      "000-baseline",
      "001-mid",
      "002-end",
    ]);

    const corruptDir = join(dir, "corrupt");
    await mkdir(join(corruptDir, "epoch-2"), { recursive: true });
    await writeFile(join(corruptDir, "epoch-2/manifest.json"), "{bad json");
    await expect(
      runEpochCommand(
        ["record", "--id", "000-base", "--label", "Base", "--plans", plans0],
        { ...host, resultsDir: corruptDir },
      ),
    ).rejects.toThrow();
  });

  test("analyzes snapshots in markdown/json and validates snapshot shape and errors", async () => {
    const dir = await makeTempDir();
    const resultsDir = join(dir, "results");
    const plans0 = join(dir, "plans-0.json");
    const plans1 = join(dir, "plans-1.json");
    await Promise.all([
      writeSamplePlans(3, plans0),
      writeSamplePlans(0, plans1),
    ]);

    const host = { repoRoot: dir, resultsDir, print: () => undefined };
    await runEpochCommand(
      [
        "record",
        "--id",
        "000-baseline",
        "--label",
        "Base",
        "--kind",
        "baseline",
        "--plans",
        plans0,
      ],
      host,
    );
    await expect(runEpochCommand(["analyze"], host)).rejects.toThrow(
      /Need at least 2/u,
    );

    await runEpochCommand(
      ["record", "--id", "001-after", "--label", "After", "--plans", plans1],
      host,
    );

    const mdOut: string[] = [];
    expect(
      await runEpochCommand(["analyze"], {
        ...host,
        print: (line) => mdOut.push(line),
      }),
    ).toBe(0);
    expect(mdOut.join("\n")).toContain("`000-baseline` -> `001-after`");

    const jsonOut: string[] = [];
    expect(
      await runEpochCommand(
        ["analyze", "--from", "000-baseline", "--to", "001-after", "--json"],
        { ...host, print: (line) => jsonOut.push(line) },
      ),
    ).toBe(0);
    const parsed = JSON.parse(jsonOut.join("\n"));
    expect(parsed.beforeId).toBe("000-baseline");
    expect(parsed.afterId).toBe("001-after");

    await expect(
      runEpochCommand(["analyze", "--from", "missing"], host),
    ).rejects.toThrow(/Unknown --from/u);
    await expect(
      runEpochCommand(["analyze", "--to", "missing"], host),
    ).rejects.toThrow(/Unknown --to/u);
  });

  test("rejects malformed snapshots, duplicate manifest IDs, escapes, and mixed revisions", async () => {
    const dir = await makeTempDir();
    const resultsDir = join(dir, "results");
    const plans0 = join(dir, "plans-0.json");
    await writeSamplePlans(3, plans0);
    const host = { repoRoot: dir, resultsDir, print: () => undefined };
    await runEpochCommand(
      [
        "record",
        "--id",
        "000-baseline",
        "--label",
        "Base",
        "--kind",
        "baseline",
        "--plans",
        plans0,
      ],
      host,
    );

    const snapPath = join(resultsDir, "epoch-2/snapshots/000-baseline.json");
    await writeFile(
      snapPath,
      JSON.stringify({ schemaVersion: 1, epoch: 2, id: 123 }),
    );
    await expect(runEpochCommand(["render"], host)).rejects.toThrow(
      /missing string field 'id'/u,
    );

    const baseSnap = {
      schemaVersion: 1,
      epoch: 2,
      id: "000-baseline",
      label: "Base",
      kind: "baseline",
      recordedAt: "2026-11-27T00:00:00Z",
      revision: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      dirty: false,
      issues: [],
      runtime: { bun: "1", platform: "darwin", arch: "arm64", cpu: null },
    };
    await writeFile(snapPath, JSON.stringify({ ...baseSnap, canaries: {} }));
    await expect(runEpochCommand(["render"], host)).rejects.toThrow(
      /canaryCount/u,
    );

    await writeFile(snapPath, JSON.stringify({ ...baseSnap, id: "wrong-id" }));
    await expect(runEpochCommand(["render"], host)).rejects.toThrow(
      /does not match manifest entry/u,
    );

    const manifestPath = join(resultsDir, "epoch-2/manifest.json");
    const manifest = JSON.parse(
      await readFile(manifestPath, "utf8"),
    ) as EpochManifest;
    const firstEntry = manifest.entries[0];
    if (!firstEntry) throw new Error("expected first manifest entry");
    await writeFile(
      manifestPath,
      JSON.stringify({ ...manifest, entries: [firstEntry, firstEntry] }),
    );
    await expect(runEpochCommand(["render"], host)).rejects.toThrow(
      /duplicate manifest entry id/u,
    );

    await writeFile(
      manifestPath,
      JSON.stringify({
        ...manifest,
        entries: [{ ...firstEntry, snapshotFile: "../escape.json" }],
      }),
    );
    await expect(runEpochCommand(["render"], host)).rejects.toThrow(/escapes/u);

    const plansRevB = join(dir, "plans-b.json");
    const reloadRevA = join(dir, "reload-a.json");
    await writeSamplePlans(
      0,
      plansRevB,
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    );
    await writeFile(
      reloadRevA,
      JSON.stringify({
        scenario: "document-reload",
        status: "complete",
        revision: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        dirty: false,
        summary: [],
      }),
    );
    await expect(
      runEpochCommand(
        [
          "record",
          "--id",
          "002-mix",
          "--label",
          "Mix",
          "--plans",
          plansRevB,
          "--reload",
          reloadRevA,
        ],
        { ...host, resultsDir: join(dir, "mix") },
      ),
    ).rejects.toThrow(/different revisions/u);
  });

  test("round-trips hydration snapshots, renders the hydration table, and compares only matching latency tiers", async () => {
    const dir = await makeTempDir();
    const resultsDir = join(dir, "results");
    const plans0 = join(dir, "plans-0.json");
    const hydBase = join(dir, "hyd-base.json");
    const hydFast = join(dir, "hyd-fast.json");
    const hydOtherLatency = join(dir, "hyd-0ms.json");
    const writeHydration = (
      path: string,
      requests: number,
      totalMs: number,
      latencyMs: number,
    ) =>
      writeFile(
        path,
        JSON.stringify({
          scenario: "cold-folder-hydration",
          status: "complete",
          revision: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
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
          ],
          measurements: [],
        }),
      );
    await Promise.all([
      writeSamplePlans(1, plans0),
      writeHydration(hydBase, 179, 24_200, 300),
      writeHydration(hydFast, 20, 4_200, 300),
      writeHydration(hydOtherLatency, 20, 400, 0),
    ]);

    const host = { repoRoot: dir, resultsDir, print: () => undefined };
    // Epoch 3 lacks hydration; Epoch 4 records baseline -> checkpoint -> mismatched latency.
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

    // Epoch 3 (no hydration) -> Epoch 4 omits hydration deltas cleanly.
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

    // Same latency compares; different latency (300ms vs 0ms) is not compared.
    const sameLatencyOut: string[] = [];
    await runEpochCommand(["analyze", "--epoch", "4", "--json"], {
      ...host,
      print: (line) => sameLatencyOut.push(line),
    });
    const sameLatency = JSON.parse(sameLatencyOut.join("\n"));
    expect(
      sameLatency.improvements.some(
        (m: { key: string }) => m.key === "hydration.coldPull.requests",
      ),
    ).toBe(true);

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
