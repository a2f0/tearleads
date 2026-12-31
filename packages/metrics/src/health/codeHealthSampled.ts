/**
 * Pure logic for the Code Health sampled series: which commit days to
 * sample, which recorded days and samples an incremental run keeps, and
 * summaries of the `agent-tool deslop`, `agent-tool state-machines`, and
 * dependency-cruiser JSON reports.
 */

import type { DayCommitTarget } from "../collectLinesLogic";
import type {
  ByteSize,
  CodeHealthDay,
  CodeHealthSampling,
  DependencyReading,
  DeslopReading,
  PackageCount,
  SampleCadence,
  StateMachineReading,
} from "./codeHealthTypes";

/** The Monday (UTC) that starts the ISO week of `date` (YYYY-MM-DD). */
export function isoWeekStart(date: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  const offset = (day.getUTCDay() + 6) % 7;
  day.setUTCDate(day.getUTCDate() - offset);
  return day.toISOString().slice(0, 10);
}

/**
 * The last commit day of each week or month, plus the latest commit day, so
 * the newest state is always sampled. `targets` are oldest first.
 */
export function selectSampleTargets(
  targets: readonly DayCommitTarget[],
  cadence: SampleCadence,
): DayCommitTarget[] {
  const periodOf = (date: string) =>
    cadence === "weekly" ? isoWeekStart(date) : date.slice(0, 7);
  const lastByPeriod = new Map<string, DayCommitTarget>();
  for (const target of targets) lastByPeriod.set(periodOf(target.date), target);
  return [...lastByPeriod.values()];
}

export interface DayPlan {
  readonly keep: readonly CodeHealthDay[];
  readonly pending: readonly DayCommitTarget[];
}

/**
 * Keeps recorded days whose revision is still HEAD's last commit of that
 * date and measures every other commit day. Days are independent, so one
 * changed day never forces later days to be measured again.
 */
export function planCodeHealthDays(
  targets: readonly DayCommitTarget[],
  recorded: readonly CodeHealthDay[],
): DayPlan {
  const byDate = new Map(recorded.map((day) => [day.date, day]));
  const keep: CodeHealthDay[] = [];
  const pending: DayCommitTarget[] = [];
  for (const target of targets) {
    const day = byDate.get(target.date);
    if (day && day.revision === target.revision) keep.push(day);
    else pending.push(target);
  }
  return { keep, pending };
}

/** Reuses samples by commit so incremental runs only measure new samples. */
export function planSamples<T extends { readonly revision: string }>(
  wanted: readonly DayCommitTarget[],
  recorded: readonly T[],
): {
  readonly cached: ReadonlyMap<string, T>;
  readonly pending: DayCommitTarget[];
} {
  const cached = new Map(recorded.map((sample) => [sample.revision, sample]));
  return {
    cached,
    pending: wanted.filter((target) => !cached.has(target.revision)),
  };
}

/** Merges freshly measured samples over cached samples in `wanted` order. */
export function mergeSampleSeries<T extends { readonly revision: string }>(
  wanted: readonly DayCommitTarget[],
  cached: ReadonlyMap<string, T>,
  measured: ReadonlyMap<string, T>,
): T[] {
  return wanted.flatMap((target) => {
    const sample = measured.get(target.revision) ?? cached.get(target.revision);
    return sample ? [sample] : [];
  });
}

function objectOf(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? { ...value }
    : {};
}

function listOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function numberOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

/** The single repository entry of an agent-tool `--json` report. */
function reportRepository(report: unknown): Readonly<Record<string, unknown>> {
  const { repos } = objectOf(report);
  const [repo] = listOf(repos);
  if (repo === undefined) throw new Error("Report lists no repository");
  return objectOf(repo);
}

/**
 * Counts each signal kind across files. `agent-tool deslop` uses `count` as
 * the number of occurrences for `long-function`, whereas `oversized-file` and
 * `micro-file` store the file's line count in `count` and `suppressions`
 * stores the number of suppressions in that cluster — so only `long-function`
 * sums `count` while the file/cluster signals count one per signal.
 */
function signalCounts(files: readonly unknown[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const file of files) {
    const { signals } = objectOf(file);
    for (const signal of listOf(signals)) {
      const { kind, count } = objectOf(signal);
      if (typeof kind !== "string") continue;
      const weight =
        kind === "long-function" && typeof count === "number"
          ? numberOf(count)
          : 1;
      counts.set(kind, (counts.get(kind) ?? 0) + weight);
    }
  }
  return counts;
}

/** Summarizes `agent-tool deslop --limit 0 --include-tests --by-dir --json`. */
export function summarizeDeslopReport(report: unknown): DeslopReading {
  const {
    files: rawFiles,
    directories: rawDirectories,
    scanned,
    more,
    duplicates,
    parametricDuplicates,
  } = reportRepository(report);
  const files = listOf(rawFiles);
  const signals = signalCounts(files);
  const directories = listOf(rawDirectories).map(objectOf);
  const sumDirectories = (key: string) =>
    directories.reduce((sum, entry) => sum + numberOf(entry[key]), 0);
  return {
    scannedFiles: numberOf(scanned),
    leadFiles: files.length + numberOf(more),
    duplicateBlocks: listOf(duplicates).length,
    parametricClones: listOf(parametricDuplicates).length,
    duplicateLines: sumDirectories("duplicateLines"),
    parametricLines: sumDirectories("parametricLines"),
    longFunctions: signals.get("long-function") ?? 0,
    oversizedFiles: signals.get("oversized-file") ?? 0,
    suppressionClusters: signals.get("suppressions") ?? 0,
    microFiles: signals.get("micro-file") ?? 0,
  };
}

/** Summarizes `agent-tool state-machines --limit 0 --json`. */
export function summarizeStateMachineReport(
  report: unknown,
): StateMachineReading {
  const { files: rawFiles, scanned, more } = reportRepository(report);
  const files = listOf(rawFiles);
  let flagSignals = 0;
  let statusSignals = 0;
  for (const file of files) {
    const { signals } = objectOf(file);
    for (const signal of listOf(signals)) {
      const { kind } = objectOf(signal);
      if (kind === "flags") flagSignals += 1;
      if (kind === "status") statusSignals += 1;
    }
  }
  return {
    scannedFiles: numberOf(scanned),
    leadFiles: files.length + numberOf(more),
    flagSignals,
    statusSignals,
  };
}

const WORKSPACE_PACKAGE = /^packages\/([^/]+)\//u;

function workspacePackage(path: unknown): string | null {
  return typeof path === "string"
    ? (WORKSPACE_PACKAGE.exec(path)?.[1] ?? null)
    : null;
}

function largest(
  counts: ReadonlyMap<string, Set<string>>,
): PackageCount | null {
  let best: PackageCount | null = null;
  for (const [name, peers] of [...counts].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    if (!best || peers.size > best.count)
      best = { package: name, count: peers.size };
  }
  return best;
}

function addPeer(
  map: Map<string, Set<string>>,
  key: string,
  peer: string,
): void {
  const peers = map.get(key) ?? new Set<string>();
  peers.add(peer);
  map.set(key, peers);
}

/**
 * Workspace topology from dependency-cruiser's JSON report: modules,
 * resolved dependencies, packages, distinct cross-package edges, and the
 * packages with the most distinct dependents (fan-in) and dependencies
 * (fan-out).
 */
export function summarizeDependencyReport(
  report: unknown,
  subsystems: number | null,
): DependencyReading {
  const { modules, summary } = objectOf(report);
  const { violations } = objectOf(summary);
  const moduleList = listOf(modules).map(objectOf);
  const packages = new Set<string>();
  const edges = new Set<string>();
  const fanIn = new Map<string, Set<string>>();
  const fanOut = new Map<string, Set<string>>();
  let dependencies = 0;
  for (const { source, dependencies: moduleDependencies } of moduleList) {
    const from = workspacePackage(source);
    if (from) packages.add(from);
    for (const dependency of listOf(moduleDependencies)) {
      dependencies += 1;
      const { resolved } = objectOf(dependency);
      const to = workspacePackage(resolved);
      if (!from || !to || from === to) continue;
      edges.add(`${from}>${to}`);
      addPeer(fanOut, from, to);
      addPeer(fanIn, to, from);
    }
  }
  return {
    modules: moduleList.length,
    dependencies,
    packages: packages.size,
    crossPackageEdges: edges.size,
    violations: listOf(violations).length,
    subsystems,
    maxFanIn: largest(fanIn),
    maxFanOut: largest(fanOut),
  };
}

/** Sums raw and gzip bytes, or `null` when no asset was found. */
export function sumByteSizes(sizes: readonly ByteSize[]): ByteSize | null {
  if (sizes.length === 0) return null;
  return sizes.reduce(
    (total, size) => ({
      raw: total.raw + size.raw,
      gzip: total.gzip + size.gzip,
    }),
    { raw: 0, gzip: 0 },
  );
}

const TOOL_PIN = /^\s*(bun|rust)\s*=\s*"([^"]+)"/gmu;

/** The Bun and Rust versions a commit's `.mise.toml` pins, when present. */
export function readToolPins(miseToml: string): {
  readonly bun: string | null;
  readonly rust: string | null;
} {
  const pins = new Map<string, string>();
  for (const match of miseToml.matchAll(TOOL_PIN)) {
    const [, tool, version] = match;
    if (tool && version && !pins.has(tool)) pins.set(tool, version);
  }
  return { bun: pins.get("bun") ?? null, rust: pins.get("rust") ?? null };
}

/** `"recorded"` keeps the data file's cadence (or its default on a first run). */
export type CadenceChoice = SampleCadence | "recorded" | null;

export interface CollectCodeHealthOptions {
  readonly full: boolean;
  readonly ref: string;
  readonly analysis: CadenceChoice;
  readonly footprint: CadenceChoice;
}

/** Resolves a CLI cadence choice against the file's recorded cadence and default. */
export function resolveSeriesCadence(
  choice: CadenceChoice,
  recorded: SampleCadence | undefined,
  fallback: SampleCadence,
): SampleCadence | null {
  if (choice === null) return null;
  return choice === "recorded" ? (recorded ?? fallback) : choice;
}

export interface CollectionRunPlan {
  readonly activeAnalysis: SampleCadence | null;
  readonly activeFootprint: SampleCadence | null;
  readonly sampling: CodeHealthSampling;
  readonly reuseRecorded: boolean;
  readonly checkpointEachSample: boolean;
}

/**
 * Pure decision table for one `collectCodeHealth` run: which cadences to run,
 * which cadences the output records, whether cached samples are reused, and
 * whether to checkpoint after each sample (`--full` holds previously recorded
 * series intact on disk until replacements finish).
 */
export function planCollectionRun(
  options: CollectCodeHealthOptions,
  recordedSampling: CodeHealthSampling | undefined,
): CollectionRunPlan {
  const activeAnalysis = resolveSeriesCadence(
    options.analysis,
    recordedSampling?.analysis,
    "weekly",
  );
  const activeFootprint = resolveSeriesCadence(
    options.footprint,
    recordedSampling?.footprint,
    "monthly",
  );
  return {
    activeAnalysis,
    activeFootprint,
    sampling: {
      days: "daily",
      analysis: activeAnalysis ?? recordedSampling?.analysis ?? "weekly",
      footprint: activeFootprint ?? recordedSampling?.footprint ?? "monthly",
    },
    reuseRecorded: !options.full,
    checkpointEachSample: !options.full,
  };
}

function parseCadenceArg(
  value: string | undefined,
  flag: string,
): SampleCadence {
  if (value === "weekly" || value === "monthly") return value;
  throw new Error(`${flag} expects "weekly" or "monthly"`);
}

function parseRefArg(value: string | undefined, flag: string): string {
  if (!value || value.startsWith("-")) {
    throw new Error(`${flag} expects a git revision`);
  }
  return value;
}

/**
 * `--full` remeasures every day and every sampled series this run collects;
 * `--ref <rev>` walks `<rev>`'s first-parent history instead of `HEAD`;
 * `--analysis <cadence>` and `--footprint <cadence>` choose sample cadences
 * (inheriting the recorded file's cadence, or weekly analysis and monthly
 * footprint on a first run); `--no-analysis` and `--no-footprint` skip a
 * series for this run, keeping its recorded samples.
 */
export function parseCollectCodeHealthArgs(
  args: readonly string[],
): CollectCodeHealthOptions {
  let full = false;
  let ref = "HEAD";
  let analysis: CadenceChoice = "recorded";
  let footprint: CadenceChoice = "recorded";
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--full") full = true;
    else if (arg === "--ref") ref = parseRefArg(args[++index], arg);
    else if (arg === "--no-analysis") analysis = null;
    else if (arg === "--no-footprint") footprint = null;
    else if (arg === "--analysis")
      analysis = parseCadenceArg(args[++index], arg);
    else if (arg === "--footprint")
      footprint = parseCadenceArg(args[++index], arg);
    else throw new Error(`Unknown argument: ${String(arg)}`);
  }
  return { full, ref, analysis, footprint };
}
