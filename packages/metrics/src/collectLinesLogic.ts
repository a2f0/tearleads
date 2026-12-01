/**
 * Pure selection and compaction helpers for `scripts/collectLines.ts`.
 */

import type {
  CleanupPass,
  CleanupPassKind,
  CodebaseDaySnapshot,
  SplitCounts,
} from "./codebaseLines";
import type { SplitLineStats } from "./tokeiParser";

export interface DayCommitTarget {
  readonly date: string;
  readonly revision: string;
}

/**
 * Parses `git log --first-parent --format=%H %cs` output (newest-first) and
 * picks the last commit merged on each calendar day, returned oldest-first.
 */
export function selectLatestCommitsByDate(
  gitLogOutput: string,
): DayCommitTarget[] {
  const latestByDate = new Map<string, string>();
  for (const line of gitLogOutput.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [revision, date] = trimmed.split(" ");
    if (!revision || !date || latestByDate.has(date)) continue;
    latestByDate.set(date, revision);
  }
  return [...latestByDate.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([date, revision]) => ({ date, revision }));
}

export interface CleanupPassTarget {
  readonly kind: CleanupPassKind;
  readonly pr: number;
  readonly date: string;
  readonly revision: string;
  readonly parent: string;
  readonly subject: string;
}

/**
 * A cleanup pass is a squash-merged `refactor` or `cleanup` pull request whose
 * description names the skill that produced it: `deslop` (or `de-slop`) for
 * `deslopify-refactor`, `greenfield` for a `greenfield-reset` scrub.
 */
const CLEANUP_SUBJECT_PATTERN =
  /^(?:refactor|cleanup)(?:\([^)]*\))?!?: (?<description>.+) \(#(?<pr>[1-9]\d*)\)$/u;

export function classifyCleanupSubject(
  subject: string,
): { readonly kind: CleanupPassKind; readonly pr: number } | undefined {
  const { description, pr: prText } =
    CLEANUP_SUBJECT_PATTERN.exec(subject)?.groups ?? {};
  const pr = Number(prText);
  if (!description || !Number.isSafeInteger(pr)) return undefined;
  if (/\bde-?slop/iu.test(description)) return { kind: "deslop", pr };
  if (/\bgreenfield\b/iu.test(description)) return { kind: "greenfield", pr };
  return undefined;
}

/**
 * Parses `git log --first-parent --format=%H%x09%P%x09%cs%x09%s` output
 * (newest-first) and returns the cleanup passes oldest-first.
 */
export function selectCleanupPassTargets(
  gitLogOutput: string,
): CleanupPassTarget[] {
  const targets: CleanupPassTarget[] = [];
  for (const line of gitLogOutput.split("\n")) {
    const [revision, parents, date, ...subjectParts] = line.split("\t");
    const parent = parents?.split(" ")[0];
    const subject = subjectParts.join("\t").trim();
    if (!revision || !parent || !date) continue;
    const classified = classifyCleanupSubject(subject);
    if (!classified) continue;
    targets.push({ ...classified, date, revision, parent, subject });
  }
  return targets.reverse();
}

export function findPendingPassTargets(
  targets: readonly CleanupPassTarget[],
  existing: ReadonlyMap<string, CleanupPass>,
): CleanupPassTarget[] {
  return targets.filter((target) => {
    const cached = existing.get(target.revision);
    return cached?.parent !== target.parent || cached.kind !== target.kind;
  });
}

export function findPendingTargets(
  targets: readonly DayCommitTarget[],
  existing: ReadonlyMap<string, CodebaseDaySnapshot>,
): DayCommitTarget[] {
  return targets.filter(
    (target) => existing.get(target.date)?.revision !== target.revision,
  );
}

export interface CollectLinesOptions {
  readonly full: boolean;
  readonly agent?: string;
  readonly effort?: string;
  readonly prs: readonly number[];
}

const POSITIVE_INT_PATTERN = /^[1-9]\d*$/u;

function nextFlagValue(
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

function requireTrimmedOption(value: string, flag: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${flag} must not be empty.`);
  }
  return trimmed;
}

function parsePrOption(raw: string): number {
  const cleaned = raw.replace(/^#/u, "");
  if (!POSITIVE_INT_PATTERN.test(cleaned)) {
    throw new Error(`--pr must be a positive integer (got '${cleaned}').`);
  }
  return Number.parseInt(cleaned, 10);
}

interface MutableCollectLinesFlags {
  full: boolean;
  agent?: string;
  effort?: string;
  readonly prs: number[];
}

function applyCollectLinesFlag(
  args: readonly string[],
  index: number,
  flags: MutableCollectLinesFlags,
): number {
  const arg = args[index] ?? "";
  if (arg === "--full") {
    flags.full = true;
    return index;
  }
  if (arg !== "--agent" && arg !== "--effort" && arg !== "--pr") {
    throw new Error(`Unknown option: ${arg}`);
  }
  const value = nextFlagValue(args, index, arg);
  if (arg === "--agent") flags.agent = requireTrimmedOption(value, arg);
  else if (arg === "--effort") flags.effort = requireTrimmedOption(value, arg);
  else flags.prs.push(parsePrOption(value));
  return index + 1;
}

export function parseCollectLinesArgs(
  args: readonly string[],
): CollectLinesOptions {
  const flags: MutableCollectLinesFlags = { full: false, prs: [] };
  for (let index = 0; index < args.length; index += 1) {
    index = applyCollectLinesFlag(args, index, flags);
  }
  const uniquePrs = [...new Set(flags.prs)].sort((left, right) => left - right);
  const hasAttribution =
    flags.agent !== undefined || flags.effort !== undefined;
  if (uniquePrs.length > 0 && !hasAttribution) {
    throw new Error("--pr requires --agent or --effort.");
  }
  if (flags.full && hasAttribution && uniquePrs.length === 0) {
    throw new Error(
      "--full with --agent or --effort requires --pr to avoid overwriting historical passes.",
    );
  }
  return {
    full: flags.full,
    ...(flags.agent !== undefined ? { agent: flags.agent } : {}),
    ...(flags.effort !== undefined ? { effort: flags.effort } : {}),
    prs: uniquePrs,
  };
}

function updatePassAttribution(
  pass: CleanupPass,
  prior: CleanupPass | undefined,
  shouldStamp: boolean,
  agent: string | undefined,
  effort: string | undefined,
): { readonly pass: CleanupPass; readonly changed: boolean } {
  const carriedAgent = pass.agent ?? prior?.agent;
  const carriedEffort = pass.effort ?? prior?.effort;
  const nextAgent = shouldStamp ? (agent ?? carriedAgent) : carriedAgent;
  const nextEffort = shouldStamp ? (effort ?? carriedEffort) : carriedEffort;
  const changed = nextAgent !== pass.agent || nextEffort !== pass.effort;
  const { agent: _a, effort: _e, ...base } = pass;
  return {
    changed,
    pass: {
      ...base,
      ...(nextAgent !== undefined ? { agent: nextAgent } : {}),
      ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
    },
  };
}

export function validateTargetPrs(
  targets: readonly Pick<CleanupPassTarget, "pr">[],
  targetPrs: readonly number[],
): void {
  if (targetPrs.length === 0) return;
  const knownPrs = new Set(targets.map((target) => target.pr));
  for (const pr of targetPrs) {
    if (!knownPrs.has(pr)) {
      throw new Error(`Unknown cleanup pass PR: #${pr}.`);
    }
  }
}

export function applyPassAttribution(input: {
  readonly passes: readonly CleanupPass[];
  readonly newlyMeasuredRevisions: ReadonlySet<string>;
  readonly priorPassesByRevision?: ReadonlyMap<string, CleanupPass>;
  readonly agent?: string;
  readonly effort?: string;
  readonly targetPrs: readonly number[];
}): {
  readonly passes: CleanupPass[];
  readonly updatedCount: number;
  readonly stampedCount: number;
} {
  const hasAttribution =
    input.agent !== undefined || input.effort !== undefined;
  validateTargetPrs(input.passes, input.targetPrs);
  const targetPrSet = new Set(input.targetPrs);

  let updatedCount = 0;
  let stampedCount = 0;
  const passes = input.passes.map((pass) => {
    const isNew = input.newlyMeasuredRevisions.has(pass.revision);
    const shouldStamp =
      hasAttribution &&
      (targetPrSet.size > 0 ? targetPrSet.has(pass.pr) : isNew);
    if (shouldStamp) stampedCount += 1;
    const result = updatePassAttribution(
      pass,
      input.priorPassesByRevision?.get(pass.revision),
      shouldStamp,
      input.agent,
      input.effort,
    );
    if (!isNew && result.changed) updatedCount += 1;
    return result.pass;
  });
  return { passes, updatedCount, stampedCount };
}

export function finalizeCleanupPasses(input: {
  readonly passTargets: readonly CleanupPassTarget[];
  readonly existingPassesByRevision: ReadonlyMap<string, CleanupPass>;
  readonly measuredPasses: readonly CleanupPass[];
  readonly options: CollectLinesOptions;
}): {
  readonly passes: CleanupPass[];
  readonly updatedCount: number;
  readonly stampedCount: number;
} {
  validateTargetPrs(input.passTargets, input.options.prs);
  const newlyMeasuredRevisions = new Set(
    input.measuredPasses
      .filter((pass) => !input.existingPassesByRevision.has(pass.revision))
      .map((pass) => pass.revision),
  );
  const mergedByRevision = new Map<string, CleanupPass>(
    input.options.full ? [] : input.existingPassesByRevision,
  );
  for (const pass of input.measuredPasses) {
    mergedByRevision.set(pass.revision, pass);
  }
  const ordered = input.passTargets
    .map((target) => mergedByRevision.get(target.revision))
    .filter((entry): entry is CleanupPass => entry !== undefined);
  return applyPassAttribution({
    passes: ordered,
    newlyMeasuredRevisions,
    priorPassesByRevision: input.existingPassesByRevision,
    ...(input.options.agent !== undefined
      ? { agent: input.options.agent }
      : {}),
    ...(input.options.effort !== undefined
      ? { effort: input.options.effort }
      : {}),
    targetPrs: input.options.prs,
  });
}

export function toCompactSplitMap(
  entries: Readonly<Record<string, SplitLineStats>>,
): Record<string, SplitCounts> {
  const out: Record<string, SplitCounts> = {};
  for (const [key, split] of Object.entries(entries)) {
    if (
      split.source.files + split.test.files === 0 &&
      split.source.code + split.test.code === 0
    ) {
      continue;
    }
    out[key] = [
      split.source.files,
      split.source.code,
      split.test.files,
      split.test.code,
    ];
  }
  return out;
}
