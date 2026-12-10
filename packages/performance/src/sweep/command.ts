import { readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { sourceIdentity } from "../database/artifacts";
import { isLoopbackHost } from "../inProcess/postgresProxy";
import {
  privateDirectory,
  reportDirectory,
  repositoryRoot,
  saveJson,
} from "../reportFiles";
import { loadScenarioReport } from "../scenarios/report";
import {
  logTail,
  runBunProcessGroup,
  type TestProcessResult,
} from "../testProcess";
import { parseSweepOptions, sweepUsage } from "./options";
import { recreateScratchDatabase } from "./scratchDatabase";
import {
  coreScenarios,
  planSweepSuite,
  type SweepInputs,
  type SweepSuiteName,
  type SweepSuitePlan,
  sweepSuiteDatabases,
  sweepSuiteNames,
} from "./suites";

/** A suite that hangs is killed, so the sweep still reports the others. */
const suiteTimeoutMs = 45 * 60_000;

export interface SweepHost {
  readonly packageRoot: string;
  readonly reportDirectory: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly runSuite: (input: {
    readonly cwd: string;
    readonly command: readonly string[];
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly log: string;
    readonly timeoutMs: number;
  }) => Promise<TestProcessResult>;
  /** Leaves the scratch database `name` on `server` empty for its probe. */
  readonly prepareDatabase: (server: string, name: string) => Promise<void>;
  readonly source: () => { readonly revision: string; readonly dirty: boolean };
  readonly print: (text: string) => void;
}

interface SuiteRunRecord {
  readonly suite: SweepSuiteName;
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly wallMs: number;
  readonly log: string;
}

/** One suite's outcome: only a passed suite is certain to have a report. */
export type SweepSuiteResult =
  | (SuiteRunRecord & { readonly status: "passed"; readonly report: string })
  | (SuiteRunRecord & {
      readonly status: "failed";
      /** Timed out, exited nonzero, or exited zero without a report. */
      readonly reason: string;
    })
  | {
      readonly suite: SweepSuiteName;
      readonly status: "skipped";
      /** The input the suite needed and the sweep did not have. */
      readonly reason: string;
    };

/** Saved as `sweep-<run>.json`; `perf:epoch record --sweep` reads `reports`. */
export interface SweepManifest {
  readonly schemaVersion: 1;
  readonly scenario: "measurement-sweep";
  readonly runId: string;
  readonly startedAt: string;
  readonly revision: string;
  readonly dirty: boolean;
  readonly suites: readonly SweepSuiteResult[];
  readonly reports: Partial<Record<SweepSuiteName, string>>;
}

const reportLine = /^(?:Report|Saved JSON): (.+\.json)$/gmu;

/** The last JSON report a suite's output names. */
export function reportPathFromLog(log: string): string | undefined {
  let last: string | undefined;
  for (const match of log.matchAll(reportLine)) last = match[1];
  return last;
}

/**
 * Every canary's API statements in one file, in canary order. The plan
 * screen ranks statements across the whole run; request numbers and bind
 * hashes repeat between captures, and it reads neither.
 */
async function combineStatementCaptures(
  canariesReport: string,
  target: string,
): Promise<string | undefined> {
  const directory = canariesReport.replace(/\.json$/u, "");
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (Reflect.get(Object(error), "code") === "ENOENT") return undefined;
    throw error;
  }
  const captures = names
    .filter((name) => name.endsWith(".statements.jsonl"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (captures.length === 0) return undefined;
  const parts: string[] = [];
  for (const name of captures) {
    const text = await readFile(resolve(directory, name), "utf8");
    parts.push(text.endsWith("\n") || text === "" ? text : `${text}\n`);
  }
  await writeFile(target, parts.join(""), { mode: 0o600 });
  return target;
}

/** Refuses a `--postgres` URL that would not take a database name appended. */
function namedServer(option: string): string {
  let url: URL;
  try {
    url = new URL(option);
  } catch {
    throw new Error(`--postgres is not a URL: ${option}`);
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:")
    throw new Error("--postgres must be a postgres:// URL.");
  if (url.pathname !== "" && url.pathname !== "/")
    throw new Error(
      "--postgres names the server only: each probe adds its own database name.",
    );
  if (url.search !== "" || url.hash !== "")
    throw new Error("--postgres takes no query string or fragment.");
  if (!isLoopbackHost(url.hostname))
    throw new Error(
      "--postgres must name a loopback host: the sweep drops and creates its probes' databases there.",
    );
  return option.replace(/\/+$/u, "");
}

/** `postgres://user@host:port`, needed only when a chosen suite has a database. */
function postgresServer(
  option: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (option !== undefined) return namedServer(option);
  const { PGUSER: pgUser, USER: user } = env;
  const name = pgUser || user;
  if (!name)
    throw new Error(
      "Pass --postgres: neither PGUSER nor USER names a local database user.",
    );
  return `postgres://${encodeURIComponent(name)}@localhost:5432`;
}

/**
 * The environment one suite runs in. A `DATABASE_URL` the caller exported
 * never reaches a suite: the canaries and scenarios measure PGlite, and each
 * probe gets its own scratch database.
 */
function suiteEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  databaseUrl: string | undefined,
): Record<string, string | undefined> {
  const { DATABASE_URL: _ambient, ...rest } = env;
  return databaseUrl === undefined
    ? rest
    : { ...rest, DATABASE_URL: databaseUrl };
}

const defaultHost: SweepHost = {
  packageRoot: resolve(repositoryRoot, "packages/performance"),
  reportDirectory,
  env: process.env,
  runSuite: runBunProcessGroup,
  prepareDatabase: recreateScratchDatabase,
  source: sourceIdentity,
  print: (text) => console.log(text),
};

interface SuiteContext {
  readonly host: SweepHost;
  /** The scratch databases' server; absent when no chosen suite has one. */
  readonly server: string | undefined;
  /** Where this sweep keeps its logs and its combined capture. */
  readonly logs: string;
}

/**
 * Why a suite's report cannot stand for it, if it cannot. `--scenario`
 * keeps every scenario whose name contains its text, so a new scenario named
 * after a core one would join the sweep and change what a snapshot sums.
 * The report's `options.scenarios` holds those filters, not what ran: the
 * scenarios that ran are its `runs`.
 */
async function reportProblem(
  suite: SweepSuiteName,
  report: string,
): Promise<string | undefined> {
  if (suite !== "scenarios") return undefined;
  const { runs } = await loadScenarioReport(report);
  // The loader checks the report, not each run: skip one with no name.
  const ran = new Set(
    runs.flatMap((run) =>
      typeof run.scenario === "string" ? [run.scenario] : [],
    ),
  );
  const core = new Set<string>(coreScenarios);
  const extra = [...ran].filter((name) => !core.has(name));
  const absent = coreScenarios.filter((name) => !ran.has(name));
  if (extra.length === 0 && absent.length === 0) return undefined;
  return [
    "did not run exactly the core scenarios",
    ...(extra.length > 0 ? [`also ran ${extra.join(", ")}`] : []),
    ...(absent.length > 0 ? [`did not run ${absent.join(", ")}`] : []),
  ].join("; ");
}

async function runSuite(
  context: SuiteContext,
  plan: SweepSuitePlan,
): Promise<SweepSuiteResult> {
  const { host, logs, server } = context;
  const { suite } = plan;
  const log = resolve(logs, `${suite}.log`);
  if (plan.database !== undefined) {
    if (server === undefined)
      throw new Error(`${suite} has no server for ${plan.database}.`);
    await host.prepareDatabase(server, plan.database);
  }
  const run = await host.runSuite({
    cwd: host.packageRoot,
    command: [plan.script, ...plan.args],
    env: suiteEnvironment(
      host.env,
      plan.database === undefined ? undefined : `${server}/${plan.database}`,
    ),
    log,
    timeoutMs: suiteTimeoutMs,
  });
  const record: SuiteRunRecord = {
    suite,
    args: plan.args,
    exitCode: run.exitCode,
    wallMs: run.wallMs,
    log,
  };
  const report = reportPathFromLog(await readFile(log, "utf8"));
  if (run.timedOut) return { ...record, status: "failed", reason: "timed out" };
  if (run.exitCode !== 0)
    return { ...record, status: "failed", reason: `exited ${run.exitCode}` };
  if (report === undefined)
    return { ...record, status: "failed", reason: "saved no report" };
  // A report that cannot be read is this suite's failure, with the exit
  // code and wall time of the run that wrote it.
  const problem = await reportProblem(suite, report).catch((error: unknown) =>
    error instanceof Error ? error.message : String(error),
  );
  if (problem !== undefined)
    return { ...record, status: "failed", reason: problem };
  return { ...record, status: "passed", report };
}

/**
 * A suite that could not be started, or whose log could not be read, has
 * failed like one that exited nonzero: the sweep goes on to the others and
 * still saves its manifest.
 */
async function runSuiteOrFail(
  context: SuiteContext,
  suite: SweepSuiteName,
  inputs: SweepInputs,
): Promise<SweepSuiteResult> {
  const plan = planSweepSuite(suite, inputs);
  if ("missing" in plan)
    return { suite, status: "skipped", reason: `needs ${plan.missing}` };
  try {
    return await runSuite(context, plan);
  } catch (error) {
    return {
      suite,
      status: "failed",
      args: plan.args,
      exitCode: null,
      wallMs: 0,
      log: resolve(context.logs, `${suite}.log`),
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/** The end of a failed suite's log, or nothing when it never wrote one. */
async function failureTail(log: string): Promise<string> {
  try {
    return `\n${await logTail(log)}`;
  } catch {
    return "";
  }
}

async function describeResult(result: SweepSuiteResult): Promise<string> {
  if (result.status === "skipped")
    return `${result.suite}: skipped, ${result.reason}`;
  const seconds = (result.wallMs / 1000).toFixed(1);
  if (result.status === "passed")
    return `${result.suite}: passed in ${seconds} s, ${result.report}`;
  return `${result.suite}: failed (${result.reason}) after ${seconds} s, log ${result.log}${await failureTail(result.log)}`;
}

/** The inputs `next` reads: the plan screen needs the canaries' statements in one capture. */
async function inputsAfter(
  inputs: SweepInputs,
  next: SweepSuiteName | undefined,
  logs: string,
): Promise<SweepInputs> {
  if (next !== "plans" || inputs.canariesReport === undefined) return inputs;
  const planCapture = await combineStatementCaptures(
    inputs.canariesReport,
    resolve(logs, "combined-statements.jsonl"),
  );
  return planCapture === undefined ? inputs : { ...inputs, planCapture };
}

/** What to do with the manifest: record it, complete it, or rerun suites. */
function nextStep(
  manifestPath: string,
  results: readonly SweepSuiteResult[],
): string {
  const unfinished = results
    .filter((result) => result.status !== "passed")
    .map((result) => result.suite);
  if (unfinished.length > 0)
    return `The sweep is incomplete: rerun ${unfinished.join(", ")} with --suite, then pass each new report to perf:epoch record by flag beside this manifest.`;
  if (results.length < sweepSuiteNames.length)
    return "A partial sweep: pass each report to perf:epoch record by flag, beside the manifest of the full sweep it completes.";
  return `Record it with: bun run perf:epoch record --sweep ${manifestPath} --id <seq-slug> --label '<description>'`;
}

export async function runSweepCommand(
  args: readonly string[],
  host = defaultHost,
): Promise<number> {
  const options = parseSweepOptions(args);
  if (!options) {
    host.print(sweepUsage);
    return 0;
  }
  // Before anything runs: a sweep that found its server unusable at the
  // first probe would have spent the canaries and saved no manifest.
  if (options.postgres !== undefined) namedServer(options.postgres);
  const server = options.suites.some(
    (suite) => sweepSuiteDatabases[suite] !== undefined,
  )
    ? postgresServer(options.postgres, host.env)
    : undefined;
  const runId = crypto.randomUUID();
  const startedAt = new Date().toISOString();
  const source = host.source();
  const logs = await privateDirectory(
    resolve(host.reportDirectory, `sweep-${runId}`),
  );
  const context: SuiteContext = { host, server, logs };
  const results: SweepSuiteResult[] = [];
  const reports: Partial<Record<SweepSuiteName, string>> = {};
  let inputs: SweepInputs =
    options.canaries === undefined
      ? {}
      : { canariesReport: resolve(repositoryRoot, options.canaries) };

  for (const suite of options.suites) {
    inputs = await inputsAfter(inputs, suite, logs);
    const result = await runSuiteOrFail(context, suite, inputs);
    results.push(result);
    host.print(await describeResult(result));
    if (result.status !== "passed") continue;
    reports[suite] = result.report;
    if (suite === "canaries") inputs = { canariesReport: result.report };
  }

  const manifest: SweepManifest = {
    schemaVersion: 1,
    scenario: "measurement-sweep",
    runId,
    startedAt,
    ...source,
    suites: results,
    reports,
  };
  const manifestPath = await saveJson(
    `sweep-${runId}.json`,
    manifest,
    host.reportDirectory,
  );
  const complete = results.every((result) => result.status === "passed");
  host.print(`Sweep: ${manifestPath}\n${nextStep(manifestPath, results)}`);
  return complete ? 0 : 1;
}
