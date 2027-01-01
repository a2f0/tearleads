import type {
  EpochCanariesMetrics,
  EpochCanaryEntry,
  EpochScenarioEntry,
  EpochSnapshot,
} from "./schema";

function largestRow<T>(
  rows: readonly T[] | undefined,
  compare: (a: T, b: T) => number,
): T | undefined {
  return rows && rows.length > 0 ? [...rows].sort(compare)[0] : undefined;
}

function largestSharedRow<T>(
  beforeRows: readonly T[] | undefined,
  afterRows: readonly T[] | undefined,
  keyOf: (row: T) => string,
  rankOf: (row: T) => number,
): readonly [T, T] | undefined {
  if (!beforeRows || !afterRows) return undefined;
  const afterByKey = new Map(afterRows.map((row) => [keyOf(row), row]));
  let best: readonly [T, T] | undefined;
  let bestRank = -Infinity;
  for (const b of beforeRows) {
    const a = afterByKey.get(keyOf(b));
    if (!a) continue;
    const rank = rankOf(b);
    if (rank > bestRank) {
      bestRank = rank;
      best = [b, a];
    }
  }
  return best;
}

function sameSortedNames(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((name, idx) => name === sb[idx]);
}

function aggregateSharedEntries<T>(
  beforeEntries: readonly T[],
  afterEntries: readonly T[],
  nameOf: (entry: T) => string,
  pickValue: (entry: T) => number | null,
  initial: number,
  combine: (acc: number, value: number) => number,
): readonly [number, number] | undefined {
  const afterByName = new Map(afterEntries.map((e) => [nameOf(e), e]));
  let beforeAcc = initial;
  let afterAcc = initial;
  let shared = 0;
  for (const b of beforeEntries) {
    const a = afterByName.get(nameOf(b));
    if (!a) continue;
    const bv = pickValue(b);
    const av = pickValue(a);
    if (bv === null || av === null) return undefined;
    beforeAcc = combine(beforeAcc, bv);
    afterAcc = combine(afterAcc, av);
    shared += 1;
  }
  return shared > 0 ? [beforeAcc, afterAcc] : undefined;
}

function sharedBucketPair<TBucket, TEntry>(
  beforeBucket: TBucket | undefined,
  afterBucket: TBucket | undefined,
  entriesOf: (bucket: TBucket) => readonly TEntry[],
  countOf: (bucket: TBucket) => number,
  nameOf: (entry: TEntry) => string,
  pickTotal: (bucket: TBucket) => number | null,
  pickEntry: (entry: TEntry) => number | null,
  initial: number,
  combine: (acc: number, value: number) => number,
): readonly [number, number] | undefined {
  if (!beforeBucket || !afterBucket) return undefined;
  const beforeEntries = entriesOf(beforeBucket);
  const afterEntries = entriesOf(afterBucket);
  if (beforeEntries.length > 0 && afterEntries.length > 0) {
    return aggregateSharedEntries(
      beforeEntries,
      afterEntries,
      nameOf,
      pickEntry,
      initial,
      combine,
    );
  }
  if (beforeEntries.length > 0 || afterEntries.length > 0) return undefined;
  if (countOf(beforeBucket) !== countOf(afterBucket)) return undefined;
  const bv = pickTotal(beforeBucket);
  const av = pickTotal(afterBucket);
  return bv !== null && av !== null ? [bv, av] : undefined;
}

const sumReducer = (acc: number, value: number) => acc + value;
const maxReducer = (acc: number, value: number) => Math.max(acc, value);

function sharedCanaryPair(
  before: EpochSnapshot,
  after: EpochSnapshot,
  pickTotal: (c: EpochCanariesMetrics) => number | null,
  pickEntry: (e: EpochCanaryEntry) => number | null,
  initial: number,
  combine: (acc: number, value: number) => number,
): readonly [number, number] | undefined {
  return sharedBucketPair(
    before.canaries,
    after.canaries,
    (c) => c.byCanary,
    (c) => c.canaryCount,
    (e) => e.canary,
    pickTotal,
    pickEntry,
    initial,
    combine,
  );
}

export function sharedCanarySumPair(
  before: EpochSnapshot,
  after: EpochSnapshot,
  pickTotal: (c: EpochCanariesMetrics) => number | null,
  pickEntry: (e: EpochCanaryEntry) => number | null,
): readonly [number, number] | undefined {
  return sharedCanaryPair(before, after, pickTotal, pickEntry, 0, sumReducer);
}

export function sharedCanaryMaxPair(
  before: EpochSnapshot,
  after: EpochSnapshot,
  pickTotal: (c: EpochCanariesMetrics) => number | null,
  pickEntry: (e: EpochCanaryEntry) => number | null,
): readonly [number, number] | undefined {
  return sharedCanaryPair(
    before,
    after,
    pickTotal,
    pickEntry,
    -Infinity,
    maxReducer,
  );
}

export function matchingCanaryAggregatePair(
  before: EpochSnapshot,
  after: EpochSnapshot,
  pickTotal: (c: EpochCanariesMetrics) => number | null,
): readonly [number, number] | undefined {
  const bc = before.canaries;
  const ac = after.canaries;
  if (!bc || !ac) return undefined;
  if (bc.canaryCount !== ac.canaryCount) return undefined;
  if (
    !sameSortedNames(
      bc.byCanary.map((e) => e.canary),
      ac.byCanary.map((e) => e.canary),
    )
  ) {
    return undefined;
  }
  const bv = pickTotal(bc);
  const av = pickTotal(ac);
  return bv !== null && av !== null ? [bv, av] : undefined;
}

export function sharedScenarioSumPair(
  before: EpochSnapshot,
  after: EpochSnapshot,
  pickTotal: (s: NonNullable<EpochSnapshot["scenarios"]>) => number | null,
  pickEntry: (e: EpochScenarioEntry) => number | null,
): readonly [number, number] | undefined {
  return sharedBucketPair(
    before.scenarios,
    after.scenarios,
    (s) => s.byScenario,
    (s) => s.scenarioCount,
    (e) => e.scenario,
    pickTotal,
    pickEntry,
    0,
    sumReducer,
  );
}

export function settledReloadRow(snapshot: EpochSnapshot) {
  return largestRow(
    snapshot.reload?.filter((row) => row.reload === "settled"),
    (a, b) => b.documents - a.documents || b.folders - a.folders,
  );
}

export function sharedSettledReload(
  before: EpochSnapshot,
  after: EpochSnapshot,
) {
  return largestSharedRow(
    before.reload?.filter((row) => row.reload === "settled"),
    after.reload?.filter((row) => row.reload === "settled"),
    (r) => `${r.documents}:${r.folders}`,
    (r) => r.documents * 1_000_000 + r.folders,
  );
}

export function largestRealtimeDeclaration(snapshot: EpochSnapshot) {
  return largestRow(
    snapshot.realtime?.filter((row) => row.pass === "declaration"),
    (a, b) => b.size - a.size,
  );
}

export function sharedRealtimeDeclaration(
  before: EpochSnapshot,
  after: EpochSnapshot,
) {
  return largestSharedRow(
    before.realtime?.filter((row) => row.pass === "declaration"),
    after.realtime?.filter((row) => row.pass === "declaration"),
    (r) => `${r.size}`,
    (r) => r.size,
  );
}

export function largestRotationPhase(snapshot: EpochSnapshot, phase: string) {
  return largestRow(
    snapshot.rotations?.filter((row) => row.phase === phase),
    (a, b) => b.rotations - a.rotations || b.depth - a.depth,
  );
}

export function sharedRotationPhase(
  before: EpochSnapshot,
  after: EpochSnapshot,
  phase: string,
) {
  return largestSharedRow(
    before.rotations?.filter((row) => row.phase === phase),
    after.rotations?.filter((row) => row.phase === phase),
    (r) => `${r.rotations}:${r.depth}`,
    (r) => r.rotations * 1000 + r.depth,
  );
}

export function largestBaselinePhase(snapshot: EpochSnapshot, phase: string) {
  return largestRow(
    snapshot.baselines?.filter((row) => row.phase === phase),
    (a, b) => b.sizeMiB - a.sizeMiB || Number(b.race) - Number(a.race),
  );
}

export function sharedBaselinePhase(
  before: EpochSnapshot,
  after: EpochSnapshot,
  phase: string,
) {
  return largestSharedRow(
    before.baselines?.filter((row) => row.phase === phase),
    after.baselines?.filter((row) => row.phase === phase),
    (r) => `${r.sizeMiB}:${r.race}`,
    (r) => r.sizeMiB * 10 + (r.race ? 1 : 0),
  );
}

export function largestHydrationRow(snapshot: EpochSnapshot) {
  return largestRow(
    snapshot.hydration?.filter((row) => row.documents === 0),
    (a, b) =>
      b.folders - a.folders || b.fanout - a.fanout || b.latencyMs - a.latencyMs,
  );
}

export function sharedHydrationRow(
  before: EpochSnapshot,
  after: EpochSnapshot,
) {
  return largestSharedRow(
    before.hydration?.filter((row) => row.documents === 0),
    after.hydration?.filter((row) => row.documents === 0),
    (r) => `${r.folders}:${r.fanout}:${r.latencyMs}`,
    (r) => r.folders * 100_000_000 + r.fanout * 100_000 + r.latencyMs,
  );
}
