import { CURRENT_EPOCH, type EpochEntryKind } from "./schema";

export type EpochOptions =
  | {
      readonly mode: "record";
      readonly epoch?: number;
      readonly id: string;
      readonly label: string;
      readonly kind: EpochEntryKind;
      readonly pr?: number;
      readonly issues: readonly number[];
      readonly notes?: string;
      readonly agent?: string;
      readonly effort?: string;
      /** A `perf:sweep` manifest naming the reports no flag names. */
      readonly sweep?: string;
      readonly canaries?: string;
      readonly inventory?: string;
      readonly plans?: string;
      readonly scenarios?: string;
      readonly reload?: string;
      readonly realtime?: string;
      readonly rotations?: string;
      readonly baselines?: string;
      readonly hydration?: string;
      readonly resultsDir?: string;
    }
  | {
      /** Changes what is said of a recorded snapshot, not what it measured. */
      readonly mode: "annotate";
      readonly epoch?: number;
      readonly id: string;
      readonly pr?: number;
      readonly issues?: readonly number[];
      readonly notes?: string;
      readonly agent?: string;
      readonly effort?: string;
      readonly resultsDir?: string;
    }
  | {
      readonly mode: "analyze";
      readonly epoch?: number;
      readonly fromEpoch?: number;
      readonly toEpoch?: number;
      readonly from?: string;
      readonly to?: string;
      readonly json: boolean;
      readonly resultsDir?: string;
    }
  | {
      readonly mode: "render";
      readonly epoch?: number;
      readonly resultsDir?: string;
    };

export const epochUsage = `Usage:
  bun run perf:epoch record [--epoch <n>] --id <id> --label <text> [options]
  bun run perf:epoch annotate [--epoch <n>] --id <id> [--pr <number>] [--issues <csv>] [--notes <text>] [--agent <text>] [--effort <text>]
  bun run perf:epoch analyze [--epoch <n>] [--from-epoch <n>] [--to-epoch <n>] [--from <id>] [--to <id>] [--json]
  bun run perf:epoch render [--epoch <n>]

Epoch selection:
  --epoch <n>           Target epoch integer >= ${CURRENT_EPOCH} (default: latest existing epoch, or ${CURRENT_EPOCH})
  --from-epoch <n>      Analyze source epoch (default: --epoch / latest)
  --to-epoch <n>        Analyze target epoch (default: --epoch / latest)

Record options:
  --id <id>             Unique checkpoint slug (e.g. 000-baseline, 001-fix-3289)
  --label <text>        Human-readable checkpoint label
  --kind <kind>         baseline | checkpoint | final (default: checkpoint)
  --pr <number>         Optional PR number
  --issues <csv>        Comma-separated GitHub issue numbers (e.g. 3396,3342)
  --notes <text>        Optional tradeoff or measurement note
  --agent <text>        Optional agent/model that completed the operation
  --effort <text>       Optional effort level used for the operation (e.g. low, medium, high, max)
  --sweep <path>        perf:sweep manifest; supplies every active report path
                        below that is not passed explicitly. All five sweep
                        reports must come from the manifest or a flag.
  --canaries <path>     Path to perf:canaries JSON report
  --inventory <path>    Path to perf:inventory JSON report
  --plans <path>        Path to perf:plans JSON report
  --scenarios <path>    Path to perf:scenarios JSON report
  --realtime <path>     Path to perf:realtime JSON report
  --reload <path>       Optional historical reload JSON report
  --rotations <path>    Optional historical rotations JSON report
  --baselines <path>    Optional historical baselines JSON report
  --hydration <path>    Optional historical hydration JSON report
  --results-dir <path>  Override results directory (default: packages/performance/results)

Annotate sets the pull request, issues, or notes of a snapshot already
recorded, and renders the views again. A checkpoint is recorded before its
pull request exists, so its number is added this way. Each flag given
replaces that field; the measurements, revision, and date do not change.`;

function nextValue(
  args: readonly string[],
  index: number,
  flag: string,
): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${flag} requires a value.`);
  }
  return value;
}

const positiveIntPattern = /^[1-9]\d*$/u;

function parsePositiveInt(raw: string, flag: string): number {
  if (!positiveIntPattern.test(raw)) {
    throw new Error(`${flag} must be a positive integer.`);
  }
  return Number.parseInt(raw, 10);
}

function parseEpochNumber(raw: string, flag: string): number {
  const parsed = parsePositiveInt(raw, flag);
  if (parsed < CURRENT_EPOCH) {
    throw new Error(`${flag} must be an integer >= ${CURRENT_EPOCH}.`);
  }
  return parsed;
}

function parseIssueList(raw: string): number[] {
  return raw
    .split(",")
    .map((part) => part.trim().replace(/^#/, ""))
    .filter((part) => part.length > 0)
    .map((part) => {
      if (!positiveIntPattern.test(part)) {
        throw new Error(`Invalid issue number: ${part}`);
      }
      return Number.parseInt(part, 10);
    });
}

function parseKind(raw: string): EpochEntryKind {
  if (raw === "baseline" || raw === "checkpoint" || raw === "final") return raw;
  throw new Error(
    `Invalid --kind '${raw}'; expected baseline, checkpoint, or final.`,
  );
}

function parseRenderOptions(
  rest: readonly string[],
): Extract<EpochOptions, { mode: "render" }> {
  let epoch: number | undefined;
  let resultsDir: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--epoch") {
      epoch = parseEpochNumber(nextValue(rest, i, arg), arg);
      i += 1;
    } else if (arg === "--results-dir") {
      resultsDir = nextValue(rest, i, arg);
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return {
    mode: "render",
    ...(epoch !== undefined ? { epoch } : {}),
    ...(resultsDir ? { resultsDir } : {}),
  };
}

export type AnnotateOptions = Extract<EpochOptions, { mode: "annotate" }>;

interface AnnotateMutableFlags {
  id?: string;
  epoch?: number;
  pr?: number;
  issues?: number[];
  notes?: string;
  agent?: string;
  effort?: string;
  resultsDir?: string;
}

function requireTrimmedFlag(value: string, flag: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${flag} must not be empty.`);
  }
  return trimmed;
}

function applyAnnotateFlag(
  arg: string,
  value: string,
  flags: AnnotateMutableFlags,
): void {
  if (arg === "--id") flags.id = value;
  else if (arg === "--notes") flags.notes = value;
  else if (arg === "--agent") flags.agent = requireTrimmedFlag(value, arg);
  else if (arg === "--effort") {
    flags.effort = requireTrimmedFlag(value, arg).toLowerCase();
  } else if (arg === "--results-dir") flags.resultsDir = value;
  else if (arg === "--epoch") flags.epoch = parseEpochNumber(value, arg);
  else if (arg === "--pr") flags.pr = parsePositiveInt(value, arg);
  else if (arg === "--issues") {
    // Repeated, it adds to the list, as it does for `record`.
    flags.issues = [
      ...new Set([...(flags.issues ?? []), ...parseIssueList(value)]),
    ].sort((a, b) => a - b);
  } else throw new Error(`Unknown option: ${arg}`);
}

function requireAnnotation(flags: AnnotateMutableFlags): string {
  if (flags.id === undefined) throw new Error("--id is required.");
  if (
    flags.pr === undefined &&
    flags.issues === undefined &&
    flags.notes === undefined &&
    flags.agent === undefined &&
    flags.effort === undefined
  ) {
    throw new Error(
      "annotate needs --pr, --issues, --notes, --agent, or --effort.",
    );
  }
  if (flags.notes !== undefined && flags.notes.trim().length === 0) {
    throw new Error("--notes must not be empty.");
  }
  return flags.id;
}

function parseAnnotateOptions(rest: readonly string[]): AnnotateOptions {
  const flags: AnnotateMutableFlags = {};
  for (let i = 0; i < rest.length; i += 2) {
    const arg = rest[i] ?? "";
    applyAnnotateFlag(arg, nextValue(rest, i, arg), flags);
  }
  const id = requireAnnotation(flags);
  return {
    mode: "annotate",
    id,
    ...(flags.epoch !== undefined ? { epoch: flags.epoch } : {}),
    ...(flags.pr !== undefined ? { pr: flags.pr } : {}),
    ...(flags.issues !== undefined ? { issues: flags.issues } : {}),
    ...(flags.notes !== undefined ? { notes: flags.notes } : {}),
    ...(flags.agent !== undefined ? { agent: flags.agent } : {}),
    ...(flags.effort !== undefined ? { effort: flags.effort } : {}),
    ...(flags.resultsDir !== undefined ? { resultsDir: flags.resultsDir } : {}),
  };
}

const analyzeStringFlags = new Set(["--from", "--to", "--results-dir"]);
const analyzeEpochFlags = new Set(["--epoch", "--from-epoch", "--to-epoch"]);

function parseAnalyzeOptions(
  rest: readonly string[],
): Extract<EpochOptions, { mode: "analyze" }> {
  const strings = new Map<string, string>();
  const epochs = new Map<string, number>();
  let json = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? "";
    if (arg === "--json") {
      json = true;
    } else if (analyzeStringFlags.has(arg)) {
      strings.set(arg, nextValue(rest, i, arg));
      i += 1;
    } else if (analyzeEpochFlags.has(arg)) {
      epochs.set(arg, parseEpochNumber(nextValue(rest, i, arg), arg));
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  const epoch = epochs.get("--epoch");
  const fromEpoch = epochs.get("--from-epoch");
  const toEpoch = epochs.get("--to-epoch");
  const from = strings.get("--from");
  const to = strings.get("--to");
  const resultsDir = strings.get("--results-dir");
  return {
    mode: "analyze",
    json,
    ...(epoch !== undefined ? { epoch } : {}),
    ...(fromEpoch !== undefined ? { fromEpoch } : {}),
    ...(toEpoch !== undefined ? { toEpoch } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(resultsDir ? { resultsDir } : {}),
  };
}

const recordStringFlags = new Set([
  "--id",
  "--label",
  "--notes",
  "--agent",
  "--effort",
  "--sweep",
  "--canaries",
  "--inventory",
  "--plans",
  "--scenarios",
  "--reload",
  "--realtime",
  "--rotations",
  "--baselines",
  "--hydration",
  "--results-dir",
]);

function pickRecordAttribution(strings: ReadonlyMap<string, string>) {
  const rawAgent = strings.get("--agent");
  const rawEffort = strings.get("--effort");
  const agent =
    rawAgent !== undefined
      ? requireTrimmedFlag(rawAgent, "--agent")
      : undefined;
  const effort =
    rawEffort !== undefined
      ? requireTrimmedFlag(rawEffort, "--effort").toLowerCase()
      : undefined;
  return {
    ...(agent !== undefined ? { agent } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
}

function pickRecordPaths(strings: ReadonlyMap<string, string>) {
  const notes = strings.get("--notes");
  const sweep = strings.get("--sweep");
  const canaries = strings.get("--canaries");
  const inventory = strings.get("--inventory");
  const plans = strings.get("--plans");
  const scenarios = strings.get("--scenarios");
  const reload = strings.get("--reload");
  const realtime = strings.get("--realtime");
  const rotations = strings.get("--rotations");
  const baselines = strings.get("--baselines");
  const hydration = strings.get("--hydration");
  const resultsDir = strings.get("--results-dir");
  return {
    ...(notes !== undefined ? { notes } : {}),
    ...pickRecordAttribution(strings),
    ...(sweep !== undefined ? { sweep } : {}),
    ...(canaries !== undefined ? { canaries } : {}),
    ...(inventory !== undefined ? { inventory } : {}),
    ...(plans !== undefined ? { plans } : {}),
    ...(scenarios !== undefined ? { scenarios } : {}),
    ...(reload !== undefined ? { reload } : {}),
    ...(realtime !== undefined ? { realtime } : {}),
    ...(rotations !== undefined ? { rotations } : {}),
    ...(baselines !== undefined ? { baselines } : {}),
    ...(hydration !== undefined ? { hydration } : {}),
    ...(resultsDir !== undefined ? { resultsDir } : {}),
  };
}

function requireIdAndLabel(strings: ReadonlyMap<string, string>) {
  const id = strings.get("--id") ?? "";
  const label = (strings.get("--label") ?? "").trim();
  if (!/^[a-z0-9][a-z0-9_-]*$/u.test(id)) {
    throw new Error("--id is required and must match /^[a-z0-9][a-z0-9_-]*$/.");
  }
  if (label.length === 0) throw new Error("--label is required.");
  return { id, label };
}

function isRecordFlag(arg: string): boolean {
  return (
    recordStringFlags.has(arg) ||
    arg === "--epoch" ||
    arg === "--kind" ||
    arg === "--pr" ||
    arg === "--issues"
  );
}

interface RecordMutableFlags {
  epoch?: number;
  kind: EpochEntryKind;
  pr?: number;
  readonly issues: number[];
}

function applyRecordFlag(
  arg: string,
  value: string,
  strings: Map<string, string>,
  flags: RecordMutableFlags,
): void {
  if (recordStringFlags.has(arg)) strings.set(arg, value);
  else if (arg === "--epoch") flags.epoch = parseEpochNumber(value, arg);
  else if (arg === "--kind") flags.kind = parseKind(value);
  else if (arg === "--pr") flags.pr = parsePositiveInt(value, arg);
  else if (arg === "--issues") flags.issues.push(...parseIssueList(value));
}

function parseRecordOptions(
  rest: readonly string[],
): Extract<EpochOptions, { mode: "record" }> {
  const strings = new Map<string, string>();
  const flags: RecordMutableFlags = { kind: "checkpoint", issues: [] };

  for (let i = 0; i < rest.length; i += 2) {
    const arg = rest[i] ?? "";
    if (!isRecordFlag(arg)) throw new Error(`Unknown option: ${arg}`);
    applyRecordFlag(arg, nextValue(rest, i, arg), strings, flags);
  }

  return {
    mode: "record",
    ...(flags.epoch !== undefined ? { epoch: flags.epoch } : {}),
    ...requireIdAndLabel(strings),
    kind: flags.kind,
    issues: [...new Set(flags.issues)].sort((a, b) => a - b),
    ...(flags.pr !== undefined ? { pr: flags.pr } : {}),
    ...pickRecordPaths(strings),
  };
}

export function parseEpochOptions(
  args: readonly string[],
): EpochOptions | null {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    return null;
  }
  const [subcommand, ...rest] = args;
  if (subcommand === "render") return parseRenderOptions(rest);
  if (subcommand === "analyze") return parseAnalyzeOptions(rest);
  if (subcommand === "record") return parseRecordOptions(rest);
  if (subcommand === "annotate") return parseAnnotateOptions(rest);
  throw new Error(`Unknown subcommand: ${subcommand}`);
}
