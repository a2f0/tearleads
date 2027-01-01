import { readFile } from "node:fs/promises";
import { cpus } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { sourceIdentity } from "./database/artifacts";
import { integer } from "./inProcess/optionValues";
import type {
  ProfileCaptureFlagOptions,
  ProfileHostBase,
  ProfileReportStatus,
  ProfileRunStatus,
  ProfileRuntime,
  RunCaptureState,
} from "./profileSummary";
import {
  privateDirectory,
  reportDirectory,
  repositoryRoot,
  saveJson,
  saveReportFile,
} from "./reportFiles";
import { readCaptureFile } from "./statements/captureFile";
import { logTail } from "./testProcess";

export interface ProfileRunFlagOptions extends ProfileCaptureFlagOptions {
  readonly filters: readonly string[];
  readonly samples: number;
  readonly baseline: string | null;
}

export type ProfileCliOptions =
  | ({ readonly mode: "run" } & ProfileRunFlagOptions)
  | {
      readonly mode: "compare";
      readonly before: string;
      readonly after: string;
    };

export interface ProfileCapturePaths {
  readonly statements?: {
    readonly out: string;
    readonly paramHash: boolean;
  };
  readonly clientSql?: { readonly out: string };
  readonly payloadAudit?: {
    readonly out: string;
    readonly stacks: boolean;
  };
}

export interface ProfileCommandRunContext {
  readonly runId: string;
  readonly startedAt: string;
  readonly revision: string;
  readonly dirty: boolean;
  readonly runtime: ProfileRuntime;
}

interface NamedProfileItem {
  readonly name: string;
}

interface LoggedProfileRun {
  readonly status: ProfileRunStatus;
  readonly log: string;
}

interface IdentifiableProfileReport {
  readonly runId: string;
  readonly revision: string;
  readonly status: ProfileReportStatus;
}

export type ProfileReportCommonOptions = {
  readonly samples: number;
} & ProfileCaptureFlagOptions;

export interface ProfileCliConfig {
  readonly filterFlag: "canary" | "scenario";
  readonly pluralNoun: string;
}

export function profileCliConfig(
  filterFlag: ProfileCliConfig["filterFlag"],
  pluralNoun: string,
): ProfileCliConfig {
  return { filterFlag, pluralNoun };
}

export interface ProfileCommandSpec<
  TItem extends NamedProfileItem,
  TRun extends LoggedProfileRun,
  TReport extends IdentifiableProfileReport,
> {
  readonly cliConfig: ProfileCliConfig;
  readonly usage: string;
  readonly filePrefix: string;
  readonly select: (
    items: readonly TItem[],
    filters: readonly string[],
  ) => TItem[];
  readonly loadReport: (absolutePath: string) => Promise<TReport>;
  readonly runItem: (input: {
    readonly item: TItem;
    readonly sample: number;
    readonly name: string;
    readonly logsDir: string;
    readonly log: string;
    readonly captures: ProfileCapturePaths;
  }) => Promise<TRun>;
  readonly describeRun: (run: TRun) => string;
  readonly buildReport: (
    context: ProfileCommandRunContext,
    filters: readonly string[],
    options: ProfileReportCommonOptions,
    runs: readonly TRun[],
    status: ProfileReportStatus,
  ) => TReport;
  readonly formatReport: (report: TReport) => string;
  readonly compareReports: (
    before: TReport,
    after: TReport,
    labels: { readonly before: string; readonly after: string },
  ) => string;
}

const baseCliOptions = {
  samples: { type: "string" },
  baseline: { type: "string" },
  compare: { type: "boolean", default: false },
  statements: { type: "boolean", default: false },
  "param-hash": { type: "boolean", default: false },
  "client-statements": { type: "boolean", default: false },
  "payload-audit": { type: "boolean", default: false },
  stacks: { type: "boolean", default: false },
  help: { type: "boolean", default: false },
} as const;

function parseCompareOptions(
  positionals: readonly string[],
  hasRunFlags: boolean,
  pluralNoun: string,
): Extract<ProfileCliOptions, { mode: "compare" }> {
  const [before, after, ...rest] = positionals;
  if (!before || !after || rest.length > 0) {
    throw new Error("--compare takes exactly two report paths.");
  }
  if (hasRunFlags) {
    throw new Error(`--compare reads saved reports; it runs no ${pluralNoun}.`);
  }
  return { mode: "compare", before, after };
}

/** Parses shared CLI flags for `perf:canaries` and `perf:scenarios`. */
function parseProfileCliOptions(
  args: string[],
  config: ProfileCliConfig,
): ProfileCliOptions | null {
  const parsed =
    config.filterFlag === "canary"
      ? parseArgs({
          args,
          options: {
            canary: { type: "string", multiple: true, default: [] },
            ...baseCliOptions,
          },
          strict: true,
          allowPositionals: true,
        })
      : parseArgs({
          args,
          options: {
            scenario: { type: "string", multiple: true, default: [] },
            ...baseCliOptions,
          },
          strict: true,
          allowPositionals: true,
        });
  const { values, positionals } = parsed;
  const filters = "canary" in values ? values.canary : values.scenario;
  if (values.help) return null;
  if (values.compare) {
    const hasRunFlags =
      filters.length > 0 ||
      values.samples !== undefined ||
      values.baseline !== undefined ||
      values.statements ||
      values["param-hash"] ||
      values["client-statements"] ||
      values["payload-audit"] ||
      values.stacks;
    return parseCompareOptions(positionals, hasRunFlags, config.pluralNoun);
  }
  if (positionals.length > 0) {
    throw new Error(`Unexpected argument ${positionals[0]}; see --help.`);
  }
  if (values["param-hash"] && !values.statements) {
    throw new Error("--param-hash needs --statements.");
  }
  if (values.stacks && !values["payload-audit"]) {
    throw new Error("--stacks needs --payload-audit.");
  }
  return {
    mode: "run",
    filters,
    samples:
      values.samples === undefined
        ? 1
        : integer(values.samples, "--samples", 1, 5),
    baseline: values.baseline ?? null,
    statements: values.statements,
    paramHash: values["param-hash"],
    clientStatements: values["client-statements"],
    payloadAudit: values["payload-audit"],
    stacks: values.stacks,
  };
}

/** Parses CLI options and maps run-mode filters into a caller-specific shape. */
export function parseProfileOptionsWith<TRun>(
  args: string[],
  config: ProfileCliConfig,
  toRun: (
    common: Omit<ProfileRunFlagOptions, "filters">,
    filters: readonly string[],
  ) => TRun,
):
  | TRun
  | {
      readonly mode: "compare";
      readonly before: string;
      readonly after: string;
    }
  | null {
  const parsed = parseProfileCliOptions(args, config);
  if (!parsed || parsed.mode === "compare") return parsed;
  const { filters, ...common } = parsed;
  return toRun(common, filters);
}

/** Shared default host wiring for `perf:canaries` and `perf:scenarios`. */
export function defaultProfileHost<TItem>(
  discover: () => Promise<TItem[]>,
): ProfileHostBase<TItem> {
  return {
    discover,
    reportDirectory,
    print: (text) => console.log(text),
  };
}

function profileReportOptions(
  options: ProfileRunFlagOptions,
): ProfileReportCommonOptions {
  return {
    samples: options.samples,
    statements: options.statements,
    paramHash: options.paramHash,
    clientStatements: options.clientStatements,
    payloadAudit: options.payloadAudit,
    stacks: options.stacks,
  };
}

function currentProfileRuntime(): ProfileRuntime {
  return {
    bun: Bun.version,
    platform: process.platform,
    arch: process.arch,
    cpu: cpus()[0]?.model ?? null,
  };
}

/** Labels a report in comparisons, flagging runs that did not complete. */
function profileReportLabel(report: {
  readonly runId: string;
  readonly revision: string;
  readonly status: ProfileReportStatus;
}): string {
  const label = `run ${report.runId} at ${report.revision.slice(0, 12)}`;
  return report.status === "complete" ? label : `${label} (${report.status})`;
}

/** Reads and validates a saved complete profile report JSON file. */
export async function loadCompleteProfileReport<
  T extends { readonly status: ProfileReportStatus },
>(
  path: string,
  isReport: (value: unknown) => value is T,
  reportDescription: string,
): Promise<T> {
  const value: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!isReport(value)) {
    throw new Error(`${path} is not a ${reportDescription}.`);
  }
  if (value.status !== "complete") {
    throw new Error(
      `${path} is a ${value.status} report; compare only complete ones.`,
    );
  }
  return value;
}

/** Reads and summarizes an optional JSONL capture file, degrading to `missing`. */
export async function readCaptureSummary<TSummary>(
  capture: string,
  summarize: (text: string) => TSummary,
): Promise<RunCaptureState<TSummary>> {
  const text = await readCaptureFile(capture).catch(() => null);
  if (text === null) return { status: "missing", capture };
  try {
    return { status: "captured", capture, summary: summarize(text) };
  } catch {
    return { status: "missing", capture };
  }
}

/** Env vars enabling optional statement, client SQL, and payload captures. */
export function profileCaptureEnv(
  captures: ProfileCapturePaths,
): Record<string, string> {
  return {
    ...(captures.statements && {
      PERF_STATEMENTS_OUT: captures.statements.out,
      PERF_STATEMENTS_PARAM_HASH: captures.statements.paramHash ? "1" : "0",
    }),
    ...(captures.clientSql && {
      PERF_CLIENT_SQL_OUT: captures.clientSql.out,
    }),
    ...(captures.payloadAudit && {
      PERF_PAYLOAD_AUDIT_OUT: captures.payloadAudit.out,
      PERF_PAYLOAD_AUDIT_STACKS: captures.payloadAudit.stacks ? "1" : "0",
    }),
  };
}

/** Filters named items case-insensitively, refusing any unmatched filter. */
export function selectNamedProfileItems<T extends { readonly name: string }>(
  items: readonly T[],
  filters: readonly string[],
  singular: string,
  pluralTitle: string,
): T[] {
  if (filters.length === 0) return [...items];
  const matches = (item: T, filter: string) =>
    item.name.toLowerCase().includes(filter.toLowerCase());
  for (const filter of filters) {
    if (!items.some((item) => matches(item, filter))) {
      throw new Error(
        `No ${singular} matches "${filter}". ${pluralTitle}: ${items.map((item) => item.name).join(", ")}.`,
      );
    }
  }
  return items.filter((item) =>
    filters.some((filter) => matches(item, filter)),
  );
}

function buildCapturePaths(
  logsDir: string,
  name: string,
  options: ProfileCaptureFlagOptions,
): ProfileCapturePaths {
  return {
    ...(options.statements && {
      statements: {
        out: resolve(logsDir, `${name}.statements.jsonl`),
        paramHash: options.paramHash,
      },
    }),
    ...(options.clientStatements && {
      clientSql: { out: resolve(logsDir, `${name}.client-sql.jsonl`) },
    }),
    ...(options.payloadAudit && {
      payloadAudit: {
        out: resolve(logsDir, `${name}.payloads.jsonl`),
        stacks: options.stacks,
      },
    }),
  };
}

async function measureProfileRuns<
  TItem extends NamedProfileItem,
  TRun extends LoggedProfileRun,
  TReport extends IdentifiableProfileReport,
>(
  items: readonly TItem[],
  options: ProfileRunFlagOptions,
  host: ProfileHostBase<TItem>,
  spec: ProfileCommandSpec<TItem, TRun, TReport>,
): Promise<TReport> {
  const runId = crypto.randomUUID();
  const logsDir = await privateDirectory(
    resolve(host.reportDirectory, `${spec.filePrefix}-${runId}`),
  );
  const context: ProfileCommandRunContext = {
    runId,
    startedAt: new Date().toISOString(),
    ...sourceIdentity(),
    runtime: currentProfileRuntime(),
  };
  const reportOptions = profileReportOptions(options);
  const runs: TRun[] = [];
  host.print(
    `${items.length} ${spec.cliConfig.pluralNoun}, ${options.samples} sample(s) each; logs in ${logsDir}`,
  );
  for (let sample = 1; sample <= options.samples; sample += 1) {
    for (const item of items) {
      const name = `${item.name}-${sample}`;
      const run = await spec.runItem({
        item,
        sample,
        name,
        logsDir,
        log: resolve(logsDir, `${name}.log`),
        captures: buildCapturePaths(logsDir, name, options),
      });
      runs.push(run);
      host.print(spec.describeRun(run));
      if (run.status !== "passed") host.print(await logTail(run.log));
      await saveJson(
        `${spec.filePrefix}-${runId}.json`,
        spec.buildReport(
          context,
          options.filters,
          reportOptions,
          runs,
          "running",
        ),
        host.reportDirectory,
      );
    }
  }
  return spec.buildReport(
    context,
    options.filters,
    reportOptions,
    runs,
    runs.every((run) => run.status === "passed") ? "complete" : "failed",
  );
}

/** Runs a profile command's help, compare, or measure-and-save workflow. */
export async function executeProfileCommand<
  TItem extends NamedProfileItem,
  TRun extends LoggedProfileRun,
  TReport extends IdentifiableProfileReport,
>(
  args: string[],
  host: ProfileHostBase<TItem>,
  spec: ProfileCommandSpec<TItem, TRun, TReport>,
): Promise<number> {
  const options = parseProfileCliOptions(args, spec.cliConfig);
  if (!options) {
    host.print(spec.usage);
    return 0;
  }
  const load = (path: string) => spec.loadReport(resolve(repositoryRoot, path));
  const compare = (before: TReport, after: TReport) =>
    spec.compareReports(before, after, {
      before: profileReportLabel(before),
      after: profileReportLabel(after),
    });
  if (options.mode === "compare") {
    const [before, after] = await Promise.all([
      load(options.before),
      load(options.after),
    ]);
    host.print(compare(before, after));
    return 0;
  }
  // Read the baseline first, so a bad path fails before running profiles.
  const baseline = options.baseline ? await load(options.baseline) : null;
  const items = spec.select(await host.discover(), options.filters);
  const final = await measureProfileRuns(items, options, host, spec);
  // Save before comparing, so a comparison that throws cannot lose the run.
  const jsonPath = await saveJson(
    `${spec.filePrefix}-${final.runId}.json`,
    final,
    host.reportDirectory,
  );
  const comparison = baseline ? compare(baseline, final) : null;
  const markdownPath = await saveReportFile(
    `${spec.filePrefix}-${final.runId}.md`,
    [spec.formatReport(final), comparison].filter(Boolean).join("\n"),
    host.reportDirectory,
  );
  if (comparison) host.print(`\n${comparison}`);
  host.print(`Report: ${jsonPath}\nMarkdown: ${markdownPath}`);
  return final.status === "complete" ? 0 : 1;
}
