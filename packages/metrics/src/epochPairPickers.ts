/**
 * Like-for-like pair pickers matching
 * `packages/performance/src/epoch/descriptorPickers.ts` so heatmap cells and
 * tooltips agree with `perf:epoch analyze` even when canary, scenario, or probe
 * sets change between checkpoints.
 */

import { field, fieldNum, isRecord } from "./epochMetricHelpers";

function asRecords(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord);
}

function largestSharedRow(
  beforeRows: readonly Record<string, unknown>[],
  afterRows: readonly Record<string, unknown>[],
  keyOf: (row: Record<string, unknown>) => string,
  rankOf: (row: Record<string, unknown>) => number,
): readonly [Record<string, unknown>, Record<string, unknown>] | undefined {
  if (beforeRows.length === 0 || afterRows.length === 0) return undefined;
  const afterByKey = new Map(afterRows.map((row) => [keyOf(row), row]));
  let best:
    | readonly [Record<string, unknown>, Record<string, unknown>]
    | undefined;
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

function collectSharedPairs(
  beforeEntries: readonly Record<string, unknown>[],
  afterEntries: readonly Record<string, unknown>[],
  nameKey: string,
  valueKey: string,
): readonly (readonly [number, number])[] | undefined {
  const afterByName = new Map<string, Record<string, unknown>>();
  for (const entry of afterEntries) {
    const name = field(entry, nameKey);
    if (typeof name === "string") afterByName.set(name, entry);
  }
  const pairs: [number, number][] = [];
  for (const b of beforeEntries) {
    const name = field(b, nameKey);
    const a = typeof name === "string" ? afterByName.get(name) : undefined;
    if (!a) continue;
    const bv = fieldNum(b, valueKey);
    const av = fieldNum(a, valueKey);
    if (bv === undefined || av === undefined) return undefined;
    pairs.push([bv, av]);
  }
  return pairs.length > 0 ? pairs : undefined;
}

function aggregateSharedEntries(
  beforeEntries: readonly Record<string, unknown>[],
  afterEntries: readonly Record<string, unknown>[],
  nameKey: string,
  valueKey: string,
  mode: "sum" | "max",
): readonly [number, number] | undefined {
  const pairs = collectSharedPairs(
    beforeEntries,
    afterEntries,
    nameKey,
    valueKey,
  );
  if (!pairs) return undefined;
  if (mode === "sum") {
    return [
      pairs.reduce((acc, [b]) => acc + b, 0),
      pairs.reduce((acc, [, a]) => acc + a, 0),
    ];
  }
  return [
    Math.max(...pairs.map(([b]) => b)),
    Math.max(...pairs.map(([, a]) => a)),
  ];
}

function sharedCanaryPair(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  totalKey: string,
  entryKey: string,
  mode: "sum" | "max",
): readonly [number, number] | undefined {
  const bc = field(before, "canaries");
  const ac = field(after, "canaries");
  if (!isRecord(bc) || !isRecord(ac)) return undefined;
  const bEntries = asRecords(field(bc, "byCanary"));
  const aEntries = asRecords(field(ac, "byCanary"));
  if (bEntries.length > 0 && aEntries.length > 0) {
    return aggregateSharedEntries(bEntries, aEntries, "canary", entryKey, mode);
  }
  if (bEntries.length > 0 || aEntries.length > 0) return undefined;
  if (fieldNum(bc, "canaryCount") !== fieldNum(ac, "canaryCount")) {
    return undefined;
  }
  const bv = fieldNum(bc, totalKey);
  const av = fieldNum(ac, totalKey);
  return bv !== undefined && av !== undefined ? [bv, av] : undefined;
}

export function sharedCanarySumPair(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  key: string,
): readonly [number, number] | undefined {
  return sharedCanaryPair(before, after, key, key, "sum");
}

export function sharedCanaryMaxPair(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  key: string,
): readonly [number, number] | undefined {
  return sharedCanaryPair(before, after, key, key, "max");
}

export function matchingCanaryAggregatePair(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  key: string,
): readonly [number, number] | undefined {
  const bc = field(before, "canaries");
  const ac = field(after, "canaries");
  if (!isRecord(bc) || !isRecord(ac)) return undefined;
  if (fieldNum(bc, "canaryCount") !== fieldNum(ac, "canaryCount")) {
    return undefined;
  }
  const bNames = asRecords(field(bc, "byCanary"))
    .map((e) => field(e, "canary"))
    .filter((v): v is string => typeof v === "string");
  const aNames = asRecords(field(ac, "byCanary"))
    .map((e) => field(e, "canary"))
    .filter((v): v is string => typeof v === "string");
  if (!sameSortedNames(bNames, aNames)) return undefined;
  const bv = fieldNum(bc, key);
  const av = fieldNum(ac, key);
  return bv !== undefined && av !== undefined ? [bv, av] : undefined;
}

export function sharedScenarioSumPair(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  key: string,
): readonly [number, number] | undefined {
  const bs = field(before, "scenarios");
  const asObj = field(after, "scenarios");
  if (!isRecord(bs) || !isRecord(asObj)) return undefined;
  const bEntries = asRecords(field(bs, "byScenario"));
  const aEntries = asRecords(field(asObj, "byScenario"));
  if (bEntries.length > 0 && aEntries.length > 0) {
    return aggregateSharedEntries(bEntries, aEntries, "scenario", key, "sum");
  }
  if (bEntries.length > 0 || aEntries.length > 0) return undefined;
  if (fieldNum(bs, "scenarioCount") !== fieldNum(asObj, "scenarioCount")) {
    return undefined;
  }
  const bv = fieldNum(bs, key);
  const av = fieldNum(asObj, key);
  return bv !== undefined && av !== undefined ? [bv, av] : undefined;
}

function pairNum(
  pair: readonly [Record<string, unknown>, Record<string, unknown>] | undefined,
  key: string,
): readonly [number, number] | undefined {
  if (!pair) return undefined;
  const b = fieldNum(pair[0], key);
  const a = fieldNum(pair[1], key);
  return b !== undefined && a !== undefined ? [b, a] : undefined;
}

export function sharedSettledReloadPair(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  key: string,
): readonly [number, number] | undefined {
  const pair = largestSharedRow(
    asRecords(field(before, "reload")).filter(
      (r) => field(r, "reload") === "settled",
    ),
    asRecords(field(after, "reload")).filter(
      (r) => field(r, "reload") === "settled",
    ),
    (r) => `${fieldNum(r, "documents") ?? 0}:${fieldNum(r, "folders") ?? 0}`,
    (r) =>
      (fieldNum(r, "documents") ?? 0) * 1_000_000 +
      (fieldNum(r, "folders") ?? 0),
  );
  return pairNum(pair, key);
}

export function sharedRealtimePair(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  key: string,
): readonly [number, number] | undefined {
  const pair = largestSharedRow(
    asRecords(field(before, "realtime")).filter(
      (r) => field(r, "pass") === "declaration",
    ),
    asRecords(field(after, "realtime")).filter(
      (r) => field(r, "pass") === "declaration",
    ),
    (r) => `${fieldNum(r, "size") ?? 0}`,
    (r) => fieldNum(r, "size") ?? 0,
  );
  return pairNum(pair, key);
}

export function sharedRotationPair(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  phase: string,
  key: string,
  skipOneRequestDiff = false,
): readonly [number, number] | undefined {
  const pair = largestSharedRow(
    asRecords(field(before, "rotations")).filter(
      (r) => field(r, "phase") === phase,
    ),
    asRecords(field(after, "rotations")).filter(
      (r) => field(r, "phase") === phase,
    ),
    (r) => `${fieldNum(r, "rotations") ?? 0}:${fieldNum(r, "depth") ?? 0}`,
    (r) => (fieldNum(r, "rotations") ?? 0) * 1000 + (fieldNum(r, "depth") ?? 0),
  );
  if (!pair) return undefined;
  if (skipOneRequestDiff) {
    const br = fieldNum(pair[0], "medianRequests");
    const ar = fieldNum(pair[1], "medianRequests");
    if (br !== undefined && ar !== undefined && Math.abs(br - ar) === 1) {
      return undefined;
    }
  }
  return pairNum(pair, key);
}

export function sharedBaselinePair(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  phase: string,
  key: string,
): readonly [number, number] | undefined {
  const pair = largestSharedRow(
    asRecords(field(before, "baselines")).filter(
      (r) => field(r, "phase") === phase,
    ),
    asRecords(field(after, "baselines")).filter(
      (r) => field(r, "phase") === phase,
    ),
    (r) => `${fieldNum(r, "sizeMiB") ?? 0}:${field(r, "race") === true}`,
    (r) =>
      (fieldNum(r, "sizeMiB") ?? 0) * 10 + (field(r, "race") === true ? 1 : 0),
  );
  return pairNum(pair, key);
}

export function sharedHydrationPair(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  key: string,
): readonly [number, number] | undefined {
  const pair = largestSharedRow(
    asRecords(field(before, "hydration")).filter(
      (r) => (fieldNum(r, "documents") ?? 0) === 0,
    ),
    asRecords(field(after, "hydration")).filter(
      (r) => (fieldNum(r, "documents") ?? 0) === 0,
    ),
    (r) =>
      `${fieldNum(r, "folders") ?? 0}:${fieldNum(r, "fanout") ?? 0}:${fieldNum(r, "latencyMs") ?? 0}`,
    (r) =>
      (fieldNum(r, "folders") ?? 0) * 100_000_000 +
      (fieldNum(r, "fanout") ?? 0) * 100_000 +
      (fieldNum(r, "latencyMs") ?? 0),
  );
  return pairNum(pair, key);
}
