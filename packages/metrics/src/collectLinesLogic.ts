/**
 * Pure selection and compaction helpers for `scripts/collectLines.ts`.
 */

import type { CodebaseDaySnapshot, SplitCounts } from "./codebaseLines";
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
