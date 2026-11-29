import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEpochCommand } from "./command";
import type { EpochManifest } from "./schema";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tearleads-multi-epoch-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function writePlans(sortQueries: number, path: string): Promise<void> {
  return writeFile(
    path,
    JSON.stringify({
      scenario: "postgres-query-plans",
      revision: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      dirty: false,
      summary: {
        inspected: 25,
        planned: 23,
        skipped: 2,
        seqScanQueries: 0,
        sortQueries,
        plans: [],
      },
    }),
  );
}

describe("multi-epoch ledger behavior", () => {
  test("rolls over epochs, sorts numerically, preserves latest README, and analyzes across epochs", async () => {
    const dir = await makeTempDir();
    const resultsDir = join(dir, "results");
    const plans0 = join(dir, "plans-0.json");
    const plans1 = join(dir, "plans-1.json");
    const plans2 = join(dir, "plans-2.json");
    await Promise.all([
      writePlans(3, plans0),
      writePlans(1, plans1),
      writePlans(0, plans2),
    ]);

    const host = { repoRoot: dir, resultsDir, print: () => undefined };
    await runEpochCommand(
      [
        "record",
        "--id",
        "000-baseline",
        "--label",
        "Epoch 2 base",
        "--kind",
        "baseline",
        "--plans",
        plans0,
      ],
      host,
    );
    await runEpochCommand(
      [
        "record",
        "--id",
        "001-final",
        "--label",
        "Epoch 2 final",
        "--kind",
        "final",
        "--plans",
        plans1,
      ],
      host,
    );

    // Start Epoch 3 explicitly; omitted --epoch now resolves to Epoch 3.
    await runEpochCommand(
      [
        "record",
        "--epoch",
        "3",
        "--id",
        "000-baseline",
        "--label",
        "Epoch 3 base",
        "--kind",
        "baseline",
        "--plans",
        plans1,
      ],
      host,
    );
    await runEpochCommand(
      [
        "record",
        "--id",
        "001-next",
        "--label",
        "Epoch 3 next",
        "--plans",
        plans2,
      ],
      host,
    );

    // Noise directories (epoch-1, epoch-02, manifestless epoch-99) are ignored.
    await mkdir(join(resultsDir, "epoch-1"), { recursive: true });
    await writeFile(
      join(resultsDir, "epoch-1/manifest.json"),
      JSON.stringify({ schemaVersion: 1, epoch: 1, entries: [] }),
    );
    await mkdir(join(resultsDir, "epoch-02"), { recursive: true });
    await writeFile(
      join(resultsDir, "epoch-02/manifest.json"),
      JSON.stringify({ schemaVersion: 1, epoch: 2, entries: [] }),
    );
    await mkdir(join(resultsDir, "epoch-99"), { recursive: true });

    // Recording into Epoch 2 keeps README.md anchored to Epoch 3 and lists both.
    await runEpochCommand(
      [
        "record",
        "--epoch",
        "2",
        "--id",
        "002-post",
        "--label",
        "Epoch 2 addendum",
        "--plans",
        plans1,
      ],
      host,
    );
    const readme3 = await readFile(join(resultsDir, "README.md"), "utf8");
    expect(readme3).toContain("**Epoch 3**");
    expect(readme3).toContain("## Epochs");
    expect(readme3).toContain("[Epoch 3](epoch-3/TRENDS.md)");
    expect(readme3).toContain("[Epoch 2](epoch-2/TRENDS.md)");
    // A later epoch's heading passes the Markdown line limit as Epoch 2's
    // does: no word starts past column 80.
    const trends3 = await readFile(
      join(resultsDir, "epoch-3/TRENDS.md"),
      "utf8",
    );
    const [heading = ""] = trends3.split("\n");
    expect(heading).toStartWith("# Performance Epoch 3: ");
    expect(heading.slice(80)).not.toMatch(/\s/u);

    // Empty higher-epoch manifest does not strip the scorecard from README.md.
    await mkdir(join(resultsDir, "epoch-4"), { recursive: true });
    await writeFile(
      join(resultsDir, "epoch-4/manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        epoch: 4,
        title: "Empty",
        startedAt: "2026-11-28T00:00:00Z",
        description: "Empty",
        entries: [],
      }),
    );
    await runEpochCommand(["render", "--epoch", "2"], host);
    const readmeWithEmpty4 = await readFile(
      join(resultsDir, "README.md"),
      "utf8",
    );
    expect(readmeWithEmpty4).toContain("## Epoch 3 Scorecard");
    expect(readmeWithEmpty4).not.toContain("[Epoch 4]");

    // Epoch 10 sorts numerically above Epoch 3 (not lexicographically before 2).
    await runEpochCommand(
      [
        "record",
        "--epoch",
        "10",
        "--id",
        "000-baseline",
        "--label",
        "Epoch 10 base",
        "--kind",
        "baseline",
        "--plans",
        plans2,
      ],
      host,
    );
    await runEpochCommand(
      [
        "record",
        "--id",
        "001-check",
        "--label",
        "Epoch 10 check",
        "--plans",
        plans2,
      ],
      host,
    );
    const epoch10Manifest = JSON.parse(
      await readFile(join(resultsDir, "epoch-10/manifest.json"), "utf8"),
    ) as EpochManifest;
    expect(epoch10Manifest.entries.map((e) => e.id)).toEqual([
      "000-baseline",
      "001-check",
    ]);
    const readme10 = await readFile(join(resultsDir, "README.md"), "utf8");
    expect(readme10).toContain("**Epoch 10**");

    // Cross-epoch analyze defaults to latest of --from-epoch -> latest of --to-epoch.
    const crossOut: string[] = [];
    expect(
      await runEpochCommand(
        ["analyze", "--from-epoch", "2", "--to-epoch", "3"],
        { ...host, print: (line) => crossOut.push(line) },
      ),
    ).toBe(0);
    expect(crossOut.join("\n")).toContain(
      "# Cross-Epoch Comparison: Epoch 2 `002-post` -> Epoch 3 `001-next`",
    );

    await expect(
      runEpochCommand(["render", "--epoch", "99"], host),
    ).rejects.toThrow(/No Epoch 99 snapshots/u);
    await expect(
      runEpochCommand(
        ["analyze", "--from-epoch", "2", "--to-epoch", "99"],
        host,
      ),
    ).rejects.toThrow(/Need at least 1 recorded Epoch 99/u);
  });

  test("rejects cross-epoch manifest/snapshot mismatches and aborts before writing on corrupt siblings", async () => {
    const dir = await makeTempDir();
    const resultsDir = join(dir, "results");
    const plans0 = join(dir, "plans-0.json");
    await writePlans(2, plans0);
    const host = { repoRoot: dir, resultsDir, print: () => undefined };

    await runEpochCommand(
      [
        "record",
        "--id",
        "000-baseline",
        "--label",
        "Epoch 2 base",
        "--kind",
        "baseline",
        "--plans",
        plans0,
      ],
      host,
    );
    await runEpochCommand(
      [
        "record",
        "--epoch",
        "3",
        "--id",
        "000-baseline",
        "--label",
        "Epoch 3 base",
        "--kind",
        "baseline",
        "--plans",
        plans0,
      ],
      host,
    );

    // Snapshot claiming epoch 2 inside epoch-3 is rejected.
    const snap3Path = join(resultsDir, "epoch-3/snapshots/000-baseline.json");
    const snap3 = JSON.parse(await readFile(snap3Path, "utf8")) as Record<
      string,
      unknown
    >;
    await writeFile(snap3Path, JSON.stringify({ ...snap3, epoch: 2 }));
    await expect(
      runEpochCommand(["render", "--epoch", "3"], host),
    ).rejects.toThrow(/not a valid Epoch 3 snapshot/u);

    // Corrupt sibling Epoch 3 aborts Epoch 2 record before mutating Epoch 2.
    const manifest2Before = await readFile(
      join(resultsDir, "epoch-2/manifest.json"),
      "utf8",
    );
    await expect(
      runEpochCommand(
        [
          "record",
          "--epoch",
          "2",
          "--id",
          "001-aborted",
          "--label",
          "Should not write",
          "--plans",
          plans0,
        ],
        host,
      ),
    ).rejects.toThrow(/not a valid Epoch 3 snapshot/u);
    expect(
      await readFile(join(resultsDir, "epoch-2/manifest.json"), "utf8"),
    ).toBe(manifest2Before);

    // Manifest claiming epoch 2 inside epoch-3 is rejected.
    const manifest3Path = join(resultsDir, "epoch-3/manifest.json");
    const manifest3 = JSON.parse(
      await readFile(manifest3Path, "utf8"),
    ) as Record<string, unknown>;
    await writeFile(manifest3Path, JSON.stringify({ ...manifest3, epoch: 2 }));
    await expect(
      runEpochCommand(["render", "--epoch", "3"], host),
    ).rejects.toThrow(/not a valid Epoch 3 manifest/u);
  });
});
