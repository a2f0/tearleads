import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, resolve } from "node:path";
import {
  reportPathFromLog,
  runSweepCommand,
  type SweepHost,
  type SweepManifest,
} from "./command";
import { parseSweepOptions } from "./options";
import { coreScenarios, planSweepSuite, sweepSuiteNames } from "./suites";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

type SuiteRun = Parameters<SweepHost["runSuite"]>[0];

/**
 * A saved `perf:scenarios` report in the real shape: `options.scenarios`
 * holds the filters the sweep passed, and `runs` what they selected.
 */
function scenarioReport(ran: readonly string[]): string {
  return JSON.stringify({
    schemaVersion: 1,
    scenario: "bob-and-alice-scenarios",
    runId: "run",
    revision: "abc123",
    status: "complete",
    options: { scenarios: coreScenarios },
    summary: [],
    runs: ran.map((scenario) => ({ scenario })),
  });
}

/**
 * A host whose suites each save `<suite>-report.json` and print its path the
 * way the real suite does, unless `fail` names them.
 */
async function fakeHost(
  input: {
    fail?: readonly string[];
    scenarios?: readonly string[];
    /** Scratch databases whose preparation throws. */
    unprepared?: readonly string[];
  } = {},
) {
  const root = await mkdtemp(resolve(tmpdir(), "sweep-command-"));
  directories.push(root);
  const reports = resolve(root, "reports");
  const runs: SuiteRun[] = [];
  const printed: string[] = [];
  /** Each database prepared and each suite started, in order. */
  const order: string[] = [];
  const host: SweepHost = {
    packageRoot: resolve(root, "package"),
    reportDirectory: reports,
    env: { USER: "tester", DATABASE_URL: "postgres://ambient/leak" },
    prepareDatabase: async (server, name) => {
      order.push(`prepare ${server}/${name}`);
      if (input.unprepared?.includes(name))
        throw new Error("the server refused the connection");
    },
    runSuite: async (run) => {
      runs.push(run);
      const suite = basename(run.log, ".log");
      order.push(`run ${suite}`);
      if (input.fail?.includes(suite)) {
        await writeFile(run.log, "boom\n");
        return { exitCode: 1, timedOut: false, wallMs: 5 };
      }
      const report = resolve(reports, `${suite}-report.json`);
      await writeFile(
        report,
        suite === "scenarios"
          ? scenarioReport(input.scenarios ?? coreScenarios)
          : "{}\n",
      );
      if (suite === "canaries") {
        const captures = resolve(reports, "canaries-report");
        await mkdir(captures, { recursive: true });
        await writeFile(
          resolve(captures, "B-1.statements.jsonl"),
          '{"label":"b","sql":"select 2","params":0}',
        );
        await writeFile(
          resolve(captures, "A-1.statements.jsonl"),
          '{"label":"a","sql":"select 1","params":0}\n',
        );
        await writeFile(resolve(captures, "A-1.log"), "not a capture\n");
      }
      const label = suite === "inventory" ? "Saved JSON" : "Report";
      await writeFile(run.log, `noise\n${label}: ${report}\nMarkdown: x.md\n`);
      return { exitCode: 0, timedOut: false, wallMs: 1234 };
    },
    source: () => ({ revision: "abc123", dirty: false }),
    print: (text) => printed.push(text),
  };
  return { host, root, reports, runs, printed, order };
}

async function savedManifest(printed: readonly string[]) {
  const line = printed.join("\n").match(/^Sweep: (.+)$/mu);
  const parsed: SweepManifest = JSON.parse(
    await readFile(line?.[1] ?? "", "utf8"),
  );
  return parsed;
}

test("runs all nine suites in order and records every report", async () => {
  const { host, reports, runs, printed } = await fakeHost();

  expect(await runSweepCommand([], host)).toBe(0);

  expect(runs.map((run) => basename(run.log, ".log"))).toEqual([
    ...sweepSuiteNames,
  ]);
  const manifest = await savedManifest(printed);
  expect(manifest).toMatchObject({
    schemaVersion: 1,
    scenario: "measurement-sweep",
    revision: "abc123",
    dirty: false,
  });
  expect(Object.keys(manifest.reports)).toEqual([...sweepSuiteNames]);
  expect(manifest.reports.inventory).toBe(
    resolve(reports, "inventory-report.json"),
  );
  expect(manifest.suites.every((suite) => suite.status === "passed")).toBe(
    true,
  );
  expect(printed.join("\n")).toContain("perf:epoch record --sweep");
});

test("gives each probe its own database and no suite the caller's", async () => {
  const { host, reports, runs, order } = await fakeHost();
  await runSweepCommand(["--postgres", "postgres://me@127.0.0.1:5433/"], host);

  // Each probe's database is emptied just before the probe runs, and no
  // other suite touches the server.
  expect(order).toEqual([
    "run canaries",
    "run inventory",
    "prepare postgres://me@127.0.0.1:5433/tearleads_plans_probe",
    "run plans",
    "run scenarios",
    ...["reload", "realtime", "rotations", "baselines", "hydration"].flatMap(
      (suite) => [
        `prepare postgres://me@127.0.0.1:5433/tearleads_${suite}_probe`,
        `run ${suite}`,
      ],
    ),
  ]);

  const urls = Object.fromEntries(
    runs.map(({ log, env: { DATABASE_URL: url } }) => [
      basename(log, ".log"),
      url,
    ]),
  );
  expect(urls).toEqual({
    canaries: undefined,
    inventory: undefined,
    plans: "postgres://me@127.0.0.1:5433/tearleads_plans_probe",
    scenarios: undefined,
    reload: "postgres://me@127.0.0.1:5433/tearleads_reload_probe",
    realtime: "postgres://me@127.0.0.1:5433/tearleads_realtime_probe",
    rotations: "postgres://me@127.0.0.1:5433/tearleads_rotations_probe",
    baselines: "postgres://me@127.0.0.1:5433/tearleads_baselines_probe",
    hydration: "postgres://me@127.0.0.1:5433/tearleads_hydration_probe",
  });
  expect(runs.map(({ env: { USER: user } }) => user)).toEqual(
    Array.from({ length: 9 }, () => "tester"),
  );

  const inventory = runs.find((run) => run.log.endsWith("inventory.log"));
  expect(inventory?.command).toEqual([
    "src/inventory/index.ts",
    "--canaries",
    resolve(reports, "canaries-report.json"),
  ]);
  const plans = runs.find((run) => run.log.endsWith("plans.log"));
  const capture = plans?.command[2] ?? "";
  expect(plans?.command).toEqual([
    "src/plans/index.ts",
    "--capture",
    capture,
    "--limit",
    "25",
  ]);
  expect(await readFile(capture, "utf8")).toBe(
    '{"label":"a","sql":"select 1","params":0}\n{"label":"b","sql":"select 2","params":0}\n',
  );
});

test("a failed suite fails the sweep and skips the suites that read it", async () => {
  const { host, runs, printed } = await fakeHost({ fail: ["canaries"] });

  expect(await runSweepCommand([], host)).toBe(1);

  const manifest = await savedManifest(printed);
  const status = Object.fromEntries(
    manifest.suites.map((suite) => [suite.suite, suite.status]),
  );
  expect(status).toMatchObject({
    canaries: "failed",
    inventory: "skipped",
    plans: "skipped",
    scenarios: "passed",
    baselines: "passed",
  });
  expect(manifest.reports.canaries).toBeUndefined();
  expect(runs).toHaveLength(7);
  const output = printed.join("\n");
  expect(output).toContain("canaries: failed (exited 1)");
  expect(output).toContain("boom");
  expect(output).toContain(
    "The sweep is incomplete: rerun canaries, inventory, plans with --suite",
  );
  expect(output).not.toContain("perf:epoch record --sweep");
});

test("reruns chosen suites against an earlier canary report", async () => {
  const { host, reports, runs, printed } = await fakeHost();
  const earlier = resolve(reports, "earlier.json");
  await mkdir(resolve(reports, "earlier"), { recursive: true });
  await writeFile(
    resolve(reports, "earlier/X-1.statements.jsonl"),
    '{"label":"x","sql":"select 3","params":0}\n',
  );

  expect(
    await runSweepCommand(
      ["--suite", "plans", "--suite", "inventory", "--canaries", earlier],
      host,
    ),
  ).toBe(0);

  expect(runs.map((run) => run.command[0])).toEqual([
    "src/inventory/index.ts",
    "src/plans/index.ts",
  ]);
  expect(runs[0]?.command).toEqual([
    "src/inventory/index.ts",
    "--canaries",
    earlier,
  ]);
  // Two suites are not a snapshot: no hint to record this manifest alone.
  const output = printed.join("\n");
  expect(output).toContain("A partial sweep");
  expect(output).not.toContain("Record it with");
});

test("a suite that exits cleanly without a report has failed", async () => {
  const { host, printed } = await fakeHost();
  const silent: SweepHost = {
    ...host,
    runSuite: async (run) => {
      await writeFile(run.log, "nothing saved\n");
      return { exitCode: 0, timedOut: false, wallMs: 1 };
    },
  };
  expect(await runSweepCommand(["--suite", "reload"], silent)).toBe(1);
  expect(printed.join("\n")).toContain("reload: failed (saved no report)");
});

test("a scenarios run that is not exactly the core set fails the sweep", async () => {
  const { host, printed } = await fakeHost({
    scenarios: [...coreScenarios.slice(1), "documentPurgeRetry"],
  });

  expect(await runSweepCommand(["--suite", "scenarios"], host)).toBe(1);

  const [scenarios] = (await savedManifest(printed)).suites;
  expect(scenarios).toMatchObject({
    status: "failed",
    reason:
      "did not run exactly the core scenarios; also ran documentPurgeRetry; did not run attachmentAccess",
  });
  expect((await savedManifest(printed)).reports.scenarios).toBeUndefined();
});

test("a scenarios report that cannot be read fails the suite with its path", async () => {
  const { host, reports, printed } = await fakeHost();
  const unreadable: SweepHost = {
    ...host,
    runSuite: async (run) => {
      const report = resolve(reports, "scenarios-report.json");
      await mkdir(reports, { recursive: true });
      await writeFile(report, '{"scenario":"something-else"}');
      await writeFile(run.log, `Report: ${report}\n`);
      return { exitCode: 0, timedOut: false, wallMs: 1 };
    },
  };

  expect(await runSweepCommand(["--suite", "scenarios"], unreadable)).toBe(1);
  expect(printed.join("\n")).toContain(
    "scenarios-report.json is not a bob-and-alice scenario report",
  );
});

test("reads the last report path a suite prints", () => {
  expect(
    reportPathFromLog("Report: /a/first.json\nReport: /a/second.json\n"),
  ).toBe("/a/second.json");
  expect(reportPathFromLog("Saved JSON: /a/inventory.json\n")).toBe(
    "/a/inventory.json",
  );
  expect(reportPathFromLog("Markdown: /a/report.md\n")).toBeUndefined();
});

test("parses sweep options and refuses ones that cannot work", () => {
  expect(parseSweepOptions(["--help"])).toBeNull();
  expect(parseSweepOptions([])).toEqual({ suites: [...sweepSuiteNames] });
  expect(
    parseSweepOptions(["--suite", "reload", "--suite", "canaries"]),
  ).toEqual({ suites: ["canaries", "reload"] });
  expect(() => parseSweepOptions(["--suite", "bogus"])).toThrow(
    /Unknown suite/,
  );
  expect(() => parseSweepOptions(["--suite"])).toThrow(/requires a value/);
  expect(() => parseSweepOptions(["--canaries", "a.json"])).toThrow(
    /earlier report/,
  );
  expect(() => parseSweepOptions(["--bogus", "x"])).toThrow(/Unknown option/);
});

test("needs a database user only when a suite needs a database", async () => {
  const { host, runs } = await fakeHost();
  const nameless = { ...host, env: {} };
  expect(await runSweepCommand(["--suite", "canaries"], nameless)).toBe(0);
  expect(runs).toHaveLength(1);
  // A full sweep learns it before the canaries run, not at the first probe.
  await expect(runSweepCommand([], nameless)).rejects.toThrow(/--postgres/);
  expect(runs).toHaveLength(1);
});

test("a suite that times out or cannot start fails, and the rest still run", async () => {
  const { host, printed } = await fakeHost();
  const flaky: SweepHost = {
    ...host,
    runSuite: async (run) => {
      const suite = basename(run.log, ".log");
      if (suite === "reload") {
        await writeFile(run.log, "still seeding\n");
        return { exitCode: null, timedOut: true, wallMs: 2_700_000 };
      }
      if (suite === "realtime") throw new Error("spawn failed: EAGAIN");
      return host.runSuite(run);
    },
  };

  expect(
    await runSweepCommand(
      ["--suite", "reload", "--suite", "realtime", "--suite", "rotations"],
      flaky,
    ),
  ).toBe(1);

  const manifest = await savedManifest(printed);
  expect(manifest.suites.map(({ suite, status }) => [suite, status])).toEqual([
    ["reload", "failed"],
    ["realtime", "failed"],
    ["rotations", "passed"],
  ]);
  expect(Object.keys(manifest.reports)).toEqual(["rotations"]);
  const output = printed.join("\n");
  expect(output).toContain("reload: failed (timed out) after 2700.0 s");
  expect(output).toContain("still seeding");
  expect(output).toContain("realtime: failed (spawn failed: EAGAIN)");
  // A suite that never started still records what it was asked to run.
  expect(manifest.suites[1]).toMatchObject({
    args: ["--sizes", "100", "--samples", "3"],
  });
  expect(output).toContain("rerun reload, realtime with --suite");
});

test("refuses a --postgres value it could not append a database to", async () => {
  const { host, runs } = await fakeHost();
  for (const [value, message] of [
    ["postgres://me@localhost:5432/mine", /names the server only/],
    ["postgres://me@localhost:5432?sslmode=require", /no query string/],
    ["http://localhost:5432", /postgres:\/\/ URL/],
    ["postgres://me@db.example.com:5432", /loopback host/],
    ["localhost", /not a URL/],
  ] as const) {
    await expect(
      runSweepCommand(["--suite", "canaries", "--postgres", value], host),
    ).rejects.toThrow(message);
  }
  // Refused before any suite ran, the canaries included.
  expect(runs).toHaveLength(0);
});

test("pins the scenario set and the probe sizes", () => {
  const scenarios = planSweepSuite("scenarios", {});
  expect("args" in scenarios && scenarios.args.slice(0, 4)).toEqual([
    "--scenario",
    coreScenarios[0],
    "--scenario",
    coreScenarios[1],
  ]);
  expect(coreScenarios).toHaveLength(11);
  expect(planSweepSuite("reload", {})).toEqual({
    suite: "reload",
    script: "src/reload/index.ts",
    args: ["--documents", "10,100", "--samples", "2", "--peer-edits", "3"],
    database: "tearleads_reload_probe",
  });
  expect(planSweepSuite("inventory", {})).toEqual({
    suite: "inventory",
    missing: "a canary report",
  });
  expect(planSweepSuite("hydration", {})).toEqual({
    suite: "hydration",
    script: "src/hydration/index.ts",
    args: ["--folders", "54", "--samples", "2", "--latency-ms", "300"],
    database: "tearleads_hydration_probe",
  });
});

test("a scratch database that cannot be emptied fails its probe alone", async () => {
  const { host, order, printed } = await fakeHost({
    unprepared: ["tearleads_reload_probe"],
  });

  expect(
    await runSweepCommand(["--suite", "reload", "--suite", "realtime"], host),
  ).toBe(1);

  // The probe never starts against rows it did not write.
  expect(order.filter((entry) => entry.startsWith("run "))).toEqual([
    "run realtime",
  ]);
  const manifest = await savedManifest(printed);
  expect(manifest.suites).toMatchObject([
    {
      suite: "reload",
      status: "failed",
      reason: "the server refused the connection",
    },
    { suite: "realtime", status: "passed" },
  ]);
});
