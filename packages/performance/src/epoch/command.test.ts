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

  test("supports multi-epoch rollover, latest-epoch default, README preservation, and cross-epoch analyze", async () => {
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

    // Start Epoch 3 explicitly; subsequent omitted --epoch calls target Epoch 3.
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

    const epoch3Manifest = JSON.parse(
      await readFile(join(resultsDir, "epoch-3/manifest.json"), "utf8"),
    ) as EpochManifest;
    expect(epoch3Manifest.epoch).toBe(3);
    expect(epoch3Manifest.entries.map((e) => e.id)).toEqual([
      "000-baseline",
      "001-next",
    ]);

    // Re-rendering Epoch 2 keeps README.md anchored to the latest Epoch 3 and lists both epochs.
    await runEpochCommand(["render", "--epoch", "2"], host);
    const readme = await readFile(join(resultsDir, "README.md"), "utf8");
    expect(readme).toContain("**Epoch 3**");
    expect(readme).toContain("## Epochs");
    expect(readme).toContain("[Epoch 3](epoch-3/TRENDS.md)");
    expect(readme).toContain("[Epoch 2](epoch-2/TRENDS.md)");

    // Cross-epoch analyze defaults to latest of --from-epoch -> latest of --to-epoch.
    const crossOut: string[] = [];
    expect(
      await runEpochCommand(
        ["analyze", "--from-epoch", "2", "--to-epoch", "3"],
        { ...host, print: (line) => crossOut.push(line) },
      ),
    ).toBe(0);
    expect(crossOut.join("\n")).toContain(
      "# Cross-Epoch Comparison: Epoch 2 `001-final` -> Epoch 3 `001-next`",
    );

    // Non-existent epoch fails cleanly on render and analyze without creating empty dirs.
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
});
