import { describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runEpochCommand } from "./command";
import {
  createEpochPlansWorkspace,
  recordPlansSnapshot,
  useEpochTempDir,
  writeSamplePlansReport,
} from "./epochTestFixtures";
import { epochUsage } from "./options";
import type { EpochManifest } from "./schema";

const makeTempDir = useEpochTempDir("tearleads-epoch-cmd-");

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
    const {
      dir,
      resultsDir,
      planPaths: [plans0 = "", plans1 = "", plans2 = ""],
      host,
    } = await createEpochPlansWorkspace(makeTempDir, [3, 1, 0], {
      includePlans: true,
    });
    expect(
      await recordPlansSnapshot(host, {
        id: "000-baseline",
        label: "Base",
        kind: "baseline",
        plansPath: plans0,
      }),
    ).toBe(0);
    expect(
      await recordPlansSnapshot(host, {
        id: "001-mid",
        label: "Mid",
        plansPath: plans1,
      }),
    ).toBe(0);
    expect(
      await recordPlansSnapshot(host, {
        id: "002-end",
        label: "End",
        plansPath: plans2,
      }),
    ).toBe(0);

    // Re-recording 001-mid compares 000-baseline -> 001-mid, not 001-mid -> 002-end.
    const updateOut: string[] = [];
    expect(
      await recordPlansSnapshot(
        { ...host, print: (line) => updateOut.push(line) },
        { id: "001-mid", label: "Mid updated", plansPath: plans1 },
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
      recordPlansSnapshot(
        { ...host, resultsDir: corruptDir },
        { id: "000-base", label: "Base", plansPath: plans0 },
      ),
    ).rejects.toThrow();
  });

  test("analyzes snapshots in markdown/json and validates snapshot shape and errors", async () => {
    const {
      planPaths: [plans0 = "", plans1 = ""],
      host,
    } = await createEpochPlansWorkspace(makeTempDir, [3, 0], {
      includePlans: true,
    });
    await recordPlansSnapshot(host, {
      id: "000-baseline",
      label: "Base",
      kind: "baseline",
      plansPath: plans0,
    });
    await expect(runEpochCommand(["analyze"], host)).rejects.toThrow(
      /Need at least 2/u,
    );

    await recordPlansSnapshot(host, {
      id: "001-after",
      label: "After",
      plansPath: plans1,
    });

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
    const {
      dir,
      resultsDir,
      planPaths: [plans0 = ""],
      host,
    } = await createEpochPlansWorkspace(makeTempDir, [3], {
      includePlans: true,
    });
    await recordPlansSnapshot(host, {
      id: "000-baseline",
      label: "Base",
      kind: "baseline",
      plansPath: plans0,
    });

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
    await writeSamplePlansReport(plansRevB, {
      sortQueries: 0,
      revision: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      includePlans: true,
    });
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
      recordPlansSnapshot(
        { ...host, resultsDir: join(dir, "mix") },
        {
          id: "002-mix",
          label: "Mix",
          plansPath: plansRevB,
          extraArgs: ["--reload", reloadRevA],
        },
      ),
    ).rejects.toThrow(/different revisions/u);
  });
});
