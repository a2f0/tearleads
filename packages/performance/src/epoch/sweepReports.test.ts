import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sweepSuiteNames } from "../sweep/suites";
import { runEpochCommand } from "./command";
import { reportPathsWithSweep } from "./sweepReports";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function writeManifest(
  manifest: Record<string, unknown>,
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tearleads-epoch-sweep-"));
  tempDirs.push(dir);
  const path = join(dir, "sweep.json");
  await writeFile(path, JSON.stringify(manifest));
  return path;
}

function sweptReports(omit: readonly string[] = []): Record<string, string> {
  return Object.fromEntries(
    sweepSuiteNames
      .filter((suite) => !omit.includes(suite))
      .map((suite) => [suite, `/reports/${suite}.json`]),
  );
}

test("names all nine reports from a full sweep, a flag replacing one", async () => {
  const sweep = await writeManifest({
    scenario: "measurement-sweep",
    reports: sweptReports(),
  });

  expect(await reportPathsWithSweep(sweep, {})).toEqual(sweptReports());
  expect(
    await reportPathsWithSweep(sweep, { plans: "/reports/replanned.json" }),
  ).toEqual({ ...sweptReports(), plans: "/reports/replanned.json" });
});

test("a flag completes a sweep whose suite failed, was skipped, or never ran", async () => {
  const sweep = await writeManifest({
    scenario: "measurement-sweep",
    suites: [
      { suite: "canaries", status: "failed" },
      { suite: "inventory", status: "skipped" },
    ],
    reports: sweptReports(["canaries", "inventory", "baselines"]),
  });

  await expect(reportPathsWithSweep(sweep, {})).rejects.toThrow(
    /no report for canaries, inventory, baselines/,
  );
  await expect(
    reportPathsWithSweep(sweep, { canaries: "/rerun/canaries.json" }),
  ).rejects.toThrow(/no report for inventory, baselines:/);
  expect(
    await reportPathsWithSweep(sweep, {
      canaries: "/rerun/canaries.json",
      inventory: "/rerun/inventory.json",
      baselines: "/rerun/baselines.json",
    }),
  ).toEqual({
    ...sweptReports(),
    canaries: "/rerun/canaries.json",
    inventory: "/rerun/inventory.json",
    baselines: "/rerun/baselines.json",
  });
});

test("refuses a file that is not a manifest and a report it cannot name", async () => {
  await expect(
    reportPathsWithSweep(
      await writeManifest({ scenario: "request-volume" }),
      {},
    ),
  ).rejects.toThrow(/not a perf:sweep manifest/);
  await expect(
    reportPathsWithSweep(
      await writeManifest({
        scenario: "measurement-sweep",
        reports: { ...sweptReports(), bogus: "/reports/bogus.json" },
      }),
      {},
    ),
  ).rejects.toThrow(/'bogus'/);
});

test("record refuses a sweep of one suite instead of dropping eight dimensions", async () => {
  const sweep = await writeManifest({
    scenario: "measurement-sweep",
    suites: [{ suite: "reload", status: "passed" }],
    reports: { reload: "/reports/reload.json" },
  });
  const resultsDir = join(tempDirs[0] ?? "", "results");

  await expect(
    runEpochCommand(
      ["record", "--id", "001-partial", "--label", "Partial", "--sweep", sweep],
      { repoRoot: tempDirs[0] ?? "", resultsDir, print: () => {} },
    ),
  ).rejects.toThrow(
    /no report for canaries, inventory, plans, scenarios, realtime, rotations, baselines, hydration/,
  );
});
