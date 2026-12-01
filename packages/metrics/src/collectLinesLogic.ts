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
