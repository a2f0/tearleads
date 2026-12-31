import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface ListedSuite {
  readonly file?: string;
  readonly specs?: readonly {
    readonly tests?: readonly { readonly projectName: string }[];
  }[];
  readonly suites?: readonly ListedSuite[];
}

export interface SpecFileEntry {
  readonly file: string;
  readonly projects: ReadonlySet<string>;
}

export interface E2eShard {
  readonly files: readonly string[];
  readonly projects: ReadonlySet<string>;
  readonly estimatedMs: number;
}

interface WeightedSpec extends SpecFileEntry {
  readonly weightMs: number;
}

interface ShardBucket {
  readonly entries: WeightedSpec[];
  readonly projects: Set<string>;
  estimatedMs: number;
}

const DEFAULT_MULTI_BROWSER_PENALTY_MS = 90_000;
const DEFAULT_UNKNOWN_WEIGHT_MS = 15_000;

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Parses `<current>/<total>` and enforces `1 <= current <= total`. */
export function parseShardSpec(raw: string): {
  readonly current: number;
  readonly total: number;
} {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(raw);
  if (!match) {
    throw new Error(
      `Invalid E2E shard ${JSON.stringify(raw)}; expected <current>/<total>`,
    );
  }
  const current = Number(match[1]);
  const total = Number(match[2]);
  if (
    !Number.isSafeInteger(current) ||
    !Number.isSafeInteger(total) ||
    current > total
  ) {
    throw new Error(
      `Invalid E2E shard ${JSON.stringify(raw)}; current must be between 1 and total`,
    );
  }
  return { current, total };
}

/** Extracts `--shard=<spec>` or `--shard <spec>` from CLI args before `--`. */
export function extractShardArg(args: readonly string[]): {
  readonly shard?: string;
  readonly rest: string[];
} {
  const separator = args.indexOf("--");
  const head = separator < 0 ? args : args.slice(0, separator);
  const tail = separator < 0 ? [] : args.slice(separator);
  const rest: string[] = [];
  let shard: string | undefined;
  const assignShard = (value: string) => {
    if (shard !== undefined)
      throw new Error("Duplicate --shard argument is not supported");
    shard = value;
  };
  for (let index = 0; index < head.length; index += 1) {
    const arg = head[index] ?? "";
    if (arg.startsWith("--shard=")) {
      assignShard(arg.slice("--shard=".length));
    } else if (arg === "--shard") {
      const value = head[index + 1];
      if (!value) throw new Error("--shard requires a <current>/<total> value");
      assignShard(value);
      index += 1;
    } else {
      rest.push(arg);
    }
  }
  rest.push(...tail);
  return shard === undefined ? { rest } : { shard, rest };
}

const PLAYWRIGHT_VALUE_FLAGS = new Set([
  "--add-reporter",
  "--browser",
  "-c",
  "--config",
  "-g",
  "--grep",
  "-G",
  "--grep-invert",
  "--global-timeout",
  "-j",
  "--workers",
  "--last-failed-file",
  "--max-failures",
  "--output",
  "--project",
  "--repeat-each",
  "--reporter",
  "--retries",
  "--run-agents",
  "--test-list",
  "--test-list-invert",
  "--timeout",
  "--trace",
  "--tsconfig",
  "--ui-host",
  "--ui-port",
  "--update-source-method",
]);

/** Rejects positional spec filters when combined with `--shard` (Playwright ORs positional filters). */
export function assertNoPositionalFilters(args: readonly string[]): void {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      if (index + 1 < args.length) {
        throw new Error(
          "Positional spec filters cannot be combined with --shard",
        );
      }
      return;
    }
    if (arg.startsWith("-")) {
      if (!arg.includes("=") && PLAYWRIGHT_VALUE_FLAGS.has(arg)) index += 1;
      continue;
    }
    throw new Error(
      `Positional spec filter ${JSON.stringify(arg)} cannot be combined with --shard`,
    );
  }
}

/** The project of every test in a `playwright test --list --reporter=json` report. */
export function listedProjects(suites: readonly ListedSuite[]): Set<string> {
  const projects = new Set<string>();
  const visit = (suite: ListedSuite) => {
    for (const spec of suite.specs ?? [])
      for (const { projectName } of spec.tests ?? []) projects.add(projectName);
    for (const child of suite.suites ?? []) visit(child);
  };
  for (const suite of suites) visit(suite);
  return projects;
}

/** Collects every top-level spec file and the projects that execute tests inside it. */
export function listedSpecFiles(
  suites: readonly ListedSuite[],
): SpecFileEntry[] {
  const byFile = new Map<string, Set<string>>();
  for (const suite of suites) {
    const projects = listedProjects([suite]);
    if (projects.size === 0) continue;
    if (!suite.file) {
      throw new Error("Listed Playwright suite has tests without a file path");
    }
    const existing = byFile.get(suite.file);
    if (existing) {
      for (const project of projects) existing.add(project);
    } else {
      byFile.set(suite.file, projects);
    }
  }
  return [...byFile.entries()]
    .sort(([left], [right]) => compareStrings(left, right))
    .map(([file, projects]) => ({ file, projects }));
}

function specWeightMs(
  file: string,
  timings: Readonly<Record<string, number>> | undefined,
  unknownWeightMs: number,
): number {
  const recorded = timings?.[file];
  return typeof recorded === "number" &&
    Number.isFinite(recorded) &&
    recorded > 0
    ? recorded
    : unknownWeightMs;
}

function isMultiBrowser(projects: ReadonlySet<string>): boolean {
  for (const project of projects) {
    if (project !== "chromium") return true;
  }
  return false;
}

function addEntry(bucket: ShardBucket | undefined, entry: WeightedSpec): void {
  if (!bucket) return;
  bucket.entries.push(entry);
  bucket.estimatedMs += entry.weightMs;
  for (const project of entry.projects) bucket.projects.add(project);
}

function pickLightestBucket(
  buckets: readonly ShardBucket[],
  penalties: readonly number[],
): ShardBucket | undefined {
  let bestIndex = 0;
  let bestScore = (buckets[0]?.estimatedMs ?? 0) + (penalties[0] ?? 0);
  for (let index = 1; index < buckets.length; index += 1) {
    const score = (buckets[index]?.estimatedMs ?? 0) + (penalties[index] ?? 0);
    if (score < bestScore) {
      bestIndex = index;
      bestScore = score;
    }
  }
  return buckets[bestIndex];
}

/**
 * Partitions spec files into `total` duration-balanced shards using greedy
 * longest-processing-time-first bin packing. Cross-browser specs (Firefox /
 * WebKit) stay grouped on the final shard with an install-time penalty so the
 * other shards only install Chromium.
 */
export function partitionE2eShards(input: {
  readonly specs: readonly SpecFileEntry[];
  readonly timings?: Readonly<Record<string, number>>;
  readonly total: number;
  readonly multiBrowserPenaltyMs?: number;
  readonly unknownWeightMs?: number;
}): E2eShard[] {
  const {
    specs,
    timings,
    total,
    multiBrowserPenaltyMs = DEFAULT_MULTI_BROWSER_PENALTY_MS,
    unknownWeightMs = DEFAULT_UNKNOWN_WEIGHT_MS,
  } = input;
  if (!Number.isSafeInteger(total) || total < 1) {
    throw new Error(`Expected positive integer shard count, got ${total}`);
  }
  const byWeightDesc = (left: WeightedSpec, right: WeightedSpec) =>
    right.weightMs - left.weightMs || compareStrings(left.file, right.file);
  const weighted: WeightedSpec[] = specs.map((spec) => ({
    ...spec,
    weightMs: specWeightMs(spec.file, timings, unknownWeightMs),
  }));
  const multi = weighted
    .filter((entry) => isMultiBrowser(entry.projects))
    .sort(byWeightDesc);
  const single = weighted
    .filter((entry) => !isMultiBrowser(entry.projects))
    .sort(byWeightDesc);

  const buckets: ShardBucket[] = Array.from({ length: total }, () => ({
    entries: [],
    projects: new Set<string>(),
    estimatedMs: 0,
  }));
  const multiIndex = total - 1;
  for (const entry of multi) addEntry(buckets[multiIndex], entry);

  const penalties = buckets.map((_, index) =>
    index === multiIndex && total > 1 && multi.length > 0
      ? multiBrowserPenaltyMs
      : 0,
  );
  for (const entry of single)
    addEntry(pickLightestBucket(buckets, penalties), entry);

  return buckets.map((bucket) => ({
    files: bucket.entries.sort(byWeightDesc).map((entry) => entry.file),
    projects: bucket.projects,
    estimatedMs: bucket.estimatedMs,
  }));
}

/** Builds an anchored Playwright CLI regex matching one spec file under `e2e/`. */
export function specFileRegex(file: string): string {
  const normalized = file.replaceAll("\\", "/");
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `[\\\\/]e2e[\\\\/]${escaped.replaceAll("/", "[\\\\/]")}$`;
}

export function loadE2eTimings(packageRoot: string): Record<string, number> {
  const raw = JSON.parse(
    readFileSync(resolve(packageRoot, "e2e-timings.json"), "utf8"),
  ) as { version?: unknown; files?: unknown };
  if (
    raw.version !== 1 ||
    raw.files === null ||
    typeof raw.files !== "object" ||
    Array.isArray(raw.files)
  ) {
    throw new Error("packages/app-web/e2e-timings.json has an invalid schema");
  }
  const files: Record<string, number> = {};
  for (const [key, value] of Object.entries(
    raw.files as Record<string, unknown>,
  )) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      files[key] = value;
    }
  }
  return files;
}

export function listAllSpecs(packageRoot: string): SpecFileEntry[] {
  const listing = Bun.spawnSync(
    [
      resolve(packageRoot, "node_modules/.bin/playwright"),
      "test",
      "--list",
      "--reporter=json",
    ],
    { cwd: packageRoot, stdout: "pipe", stderr: "inherit" },
  );
  if (listing.exitCode !== 0) {
    throw new Error(`playwright test --list exited ${listing.exitCode}`);
  }
  const report = JSON.parse(listing.stdout.toString()) as {
    suites: ListedSuite[];
  };
  return listedSpecFiles(report.suites);
}

export function selectE2eShard(
  packageRoot: string,
  rawShard: string,
): E2eShard {
  const { current, total } = parseShardSpec(rawShard);
  const specs = listAllSpecs(packageRoot);
  const timings = loadE2eTimings(packageRoot);
  const shards = partitionE2eShards({ specs, timings, total });
  const selected = shards[current - 1];
  if (!selected || selected.files.length === 0) {
    throw new Error(`E2E shard ${rawShard} selected no spec files`);
  }
  return selected;
}
