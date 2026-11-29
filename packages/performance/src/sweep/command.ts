import { readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { sourceIdentity } from "../database/artifacts";
import {
  privateDirectory,
  reportDirectory,
  repositoryRoot,
  saveJson,
} from "../reportFiles";
import { logTail, runBunProcess, type TestProcessResult } from "../testProcess";
import { parseSweepOptions, sweepUsage } from "./options";
import {
  planSweepSuite,
  type SweepInputs,
  type SweepSuiteName,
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
  readonly source: () => { readonly revision: string; readonly dirty: boolean };
  readonly print: (text: string) => void;
}

export interface SweepSuiteResult {
  readonly suite: SweepSuiteName;
  readonly status: "passed" | "failed" | "skipped";
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly wallMs: number;
  /** The suite's JSON report, when it saved one. */
  readonly report?: string;
  readonly log?: string;
  /** Why a suite was skipped or counted as failed. */
  readonly reason?: string;
}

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

function postgresServer(
  option: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (option !== undefined) return option;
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
  runSuite: runBunProcess,
  source: sourceIdentity,
  print: (text) => console.log(text),
};

interface SuiteContext {
  readonly host: SweepHost;
  /** `postgres://user@host:port` for the scratch databases. */
  readonly server: string;
  /** Where this sweep keeps its logs and its combined capture. */
  readonly logs: string;
}

function skipped(suite: SweepSuiteName, missing: string): SweepSuiteResult {
  return {
    suite,
    status: "skipped",
    args: [],
    exitCode: null,
    wallMs: 0,
    reason: `needs ${missing}`,
  };
}

function failureReason(
  run: TestProcessResult,
  report: string | undefined,
): string | undefined {
  if (run.timedOut) return "timed out";
  if (run.exitCode !== 0) return `exited ${run.exitCode}`;
  return report === undefined ? "saved no report" : undefined;
}

async function runSuite(
  context: SuiteContext,
  suite: SweepSuiteName,
  inputs: SweepInputs,
): Promise<SweepSuiteResult> {
  const { host, logs, server } = context;
  const plan = planSweepSuite(suite, inputs);
  if ("missing" in plan) return skipped(suite, plan.missing);
  const log = resolve(logs, `${suite}.log`);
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
  const report = reportPathFromLog(await readFile(log, "utf8"));
  const reason = failureReason(run, report);
  return {
    suite,
    status: reason === undefined ? "passed" : "failed",
    args: plan.args,
    exitCode: run.exitCode,
    wallMs: run.wallMs,
    ...(report !== undefined ? { report } : {}),
    log,
    ...(reason !== undefined ? { reason } : {}),
  };
}

async function describeResult(result: SweepSuiteResult): Promise<string> {
  if (result.status === "skipped")
    return `${result.suite}: skipped, ${result.reason}`;
  const seconds = (result.wallMs / 1000).toFixed(1);
  if (result.status === "passed")
    return `${result.suite}: passed in ${seconds} s, ${result.report}`;
  const tail = result.log === undefined ? "" : `\n${await logTail(result.log)}`;
  return `${result.suite}: failed (${result.reason}) after ${seconds} s, log ${result.log}${tail}`;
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

export async function runSweepCommand(
  args: readonly string[],
  host = defaultHost,
): Promise<number> {
  const options = parseSweepOptions(args);
  if (!options) {
    host.print(sweepUsage);
    return 0;
  }
  const server = postgresServer(options.postgres, host.env);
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
    const result = await runSuite(context, suite, inputs);
    results.push(result);
    host.print(await describeResult(result));
    if (result.status !== "passed" || result.report === undefined) continue;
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
  host.print(
    `Sweep: ${manifestPath}\n` +
      (complete
        ? `Record it with: bun run perf:epoch record --sweep ${manifestPath} --id <seq-slug> --label '<description>'`
        : "The sweep is incomplete: rerun the failed suites with --suite before recording."),
  );
  return complete ? 0 : 1;
}
