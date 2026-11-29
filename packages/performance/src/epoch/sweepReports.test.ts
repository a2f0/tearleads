import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEpochCommand } from "./command";
import type { EpochSnapshot } from "./schema";
import { loadSweepReports } from "./sweepReports";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tearleads-epoch-sweep-"));
  tempDirs.push(dir);
  return dir;
}

async function writePlans(path: string, sortQueries: number): Promise<string> {
  await writeFile(
    path,
    JSON.stringify({
      scenario: "postgres-query-plans",
      revision: "a".repeat(40),
      dirty: false,
      summary: {
        inspected: 25,
        planned: 25,
        skipped: 0,
        seqScanQueries: 0,
        sortQueries,
        plans: [],
      },
    }),
  );
  return path;
}

async function writeManifest(
  dir: string,
  manifest: Record<string, unknown>,
): Promise<string> {
  const path = join(dir, "sweep.json");
  await writeFile(path, JSON.stringify(manifest));
  return path;
}

async function recordedSnapshot(
  resultsDir: string,
  id: string,
): Promise<EpochSnapshot> {
  return JSON.parse(
    await readFile(join(resultsDir, "epoch-2/snapshots", `${id}.json`), "utf8"),
  );
}

test("records the reports a sweep manifest names, letting a flag override one", async () => {
  const dir = await makeTempDir();
  const resultsDir = join(dir, "results");
  const swept = await writePlans(join(dir, "plans-swept.json"), 3);
  const explicit = await writePlans(join(dir, "plans-explicit.json"), 1);
  const sweep = await writeManifest(dir, {
    scenario: "measurement-sweep",
    suites: [{ suite: "plans", status: "passed" }],
    reports: { plans: swept },
  });
  const host = { repoRoot: dir, resultsDir, print: () => {} };

  expect(
    await runEpochCommand(
      ["record", "--id", "000-swept", "--label", "Swept", "--sweep", sweep],
      host,
    ),
  ).toBe(0);
  expect((await recordedSnapshot(resultsDir, "000-swept")).plans).toMatchObject(
    { planned: 25, sortQueries: 3 },
  );

  expect(
    await runEpochCommand(
      [
        "record",
        "--id",
        "001-explicit",
        "--label",
        "Explicit",
        "--sweep",
        sweep,
        "--plans",
        explicit,
      ],
      host,
    ),
  ).toBe(0);
  expect(
    (await recordedSnapshot(resultsDir, "001-explicit")).plans,
  ).toMatchObject({ sortQueries: 1 });
});

test("refuses an incomplete sweep and a file that is not a manifest", async () => {
  const dir = await makeTempDir();
  const incomplete = await writeManifest(dir, {
    scenario: "measurement-sweep",
    suites: [
      { suite: "canaries", status: "failed" },
      { suite: "inventory", status: "skipped" },
      { suite: "reload", status: "passed" },
    ],
    reports: { reload: "/reports/reload.json" },
  });
  await expect(loadSweepReports(incomplete)).rejects.toThrow(
    /incomplete \(canaries, inventory\)/,
  );

  const other = join(dir, "other.json");
  await writeFile(other, JSON.stringify({ scenario: "request-volume" }));
  await expect(loadSweepReports(other)).rejects.toThrow(
    /not a perf:sweep manifest/,
  );

  const unknown = join(dir, "unknown.json");
  await writeFile(
    unknown,
    JSON.stringify({
      scenario: "measurement-sweep",
      suites: [],
      reports: { bogus: "/reports/bogus.json" },
    }),
  );
  await expect(loadSweepReports(unknown)).rejects.toThrow(/'bogus'/);
});
