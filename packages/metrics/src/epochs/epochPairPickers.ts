/**
 * Like-for-like pair pickers matching
 * `packages/performance/src/epoch/descriptorPickers.ts` so heatmap cells and
 * tooltips agree with `perf:epoch analyze` even when canary, scenario, or probe
 * sets change between checkpoints.
 */

import { field, fieldNum, isRecord } from "./epochMetricHelpers";

type SnapshotRow = Record<string, unknown>;
type NumPair = readonly [number, number];

export type PairPickerByKey = (
  before: SnapshotRow,
  after: SnapshotRow,
  key: string,
) => NumPair | undefined;

function asRecords(value: unknown): SnapshotRow[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord);
}

function largestSharedRow(
  beforeRows: readonly SnapshotRow[],
  afterRows: readonly SnapshotRow[],
  keyOf: (row: SnapshotRow) => string,
  rankOf: (row: SnapshotRow) => number,
): readonly [SnapshotRow, SnapshotRow] | undefined {
  if (beforeRows.length === 0 || afterRows.length === 0) return undefined;
  const afterByKey = new Map(afterRows.map((row) => [keyOf(row), row]));
  let best: readonly [SnapshotRow, SnapshotRow] | undefined;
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
  beforeEntries: readonly SnapshotRow[],
  afterEntries: readonly SnapshotRow[],
  nameKey: string,
  valueKey: string,
): readonly NumPair[] | undefined {
  const afterByName = new Map<string, SnapshotRow>();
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
  beforeEntries: readonly SnapshotRow[],
  afterEntries: readonly SnapshotRow[],
  nameKey: string,
  valueKey: string,
  mode: "sum" | "max",
): NumPair | undefined {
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

interface SectionAggregateSchema {
  readonly sectionKey: string;
  readonly entriesKey: string;
  readonly itemKey: string;
  readonly countKey: string;
}

const CANARY_SECTION: SectionAggregateSchema = {
  sectionKey: "canaries",
  entriesKey: "byCanary",
  itemKey: "canary",
  countKey: "canaryCount",
};

const SCENARIO_SECTION: SectionAggregateSchema = {
  sectionKey: "scenarios",
  entriesKey: "byScenario",
  itemKey: "scenario",
  countKey: "scenarioCount",
};

function sharedSectionAggregatePair(
  before: SnapshotRow,
  after: SnapshotRow,
  schema: SectionAggregateSchema,
  key: string,
  mode: "sum" | "max",
): NumPair | undefined {
  const bSection = field(before, schema.sectionKey);
  const aSection = field(after, schema.sectionKey);
  if (!isRecord(bSection) || !isRecord(aSection)) return undefined;
  const bEntries = asRecords(field(bSection, schema.entriesKey));
  const aEntries = asRecords(field(aSection, schema.entriesKey));
  if (bEntries.length > 0 && aEntries.length > 0) {
    return aggregateSharedEntries(
      bEntries,
      aEntries,
      schema.itemKey,
      key,
      mode,
    );
  }
  if (bEntries.length > 0 || aEntries.length > 0) return undefined;
  if (
    fieldNum(bSection, schema.countKey) !== fieldNum(aSection, schema.countKey)
  ) {
    return undefined;
  }
  const bv = fieldNum(bSection, key);
  const av = fieldNum(aSection, key);
  return bv !== undefined && av !== undefined ? [bv, av] : undefined;
}

export function sharedCanarySumPair(
  before: SnapshotRow,
  after: SnapshotRow,
  key: string,
): NumPair | undefined {
  return sharedSectionAggregatePair(before, after, CANARY_SECTION, key, "sum");
}

export function sharedCanaryMaxPair(
  before: SnapshotRow,
  after: SnapshotRow,
  key: string,
): NumPair | undefined {
  return sharedSectionAggregatePair(before, after, CANARY_SECTION, key, "max");
}

export function matchingCanaryAggregatePair(
  before: SnapshotRow,
  after: SnapshotRow,
  key: string,
): NumPair | undefined {
  const bc = field(before, "canaries");
  const ac = field(after, "canaries");
  if (!isRecord(bc) || !isRecord(ac)) return undefined;
  if (fieldNum(bc, "canaryCount") !== fieldNum(ac, "canaryCount")) {
    return undefined;
  }
  const namesOf = (section: SnapshotRow) =>
    asRecords(field(section, "byCanary"))
      .map((e) => field(e, "canary"))
      .filter((v): v is string => typeof v === "string");
  if (!sameSortedNames(namesOf(bc), namesOf(ac))) return undefined;
  const bv = fieldNum(bc, key);
  const av = fieldNum(ac, key);
  return bv !== undefined && av !== undefined ? [bv, av] : undefined;
}

export function sharedScenarioSumPair(
  before: SnapshotRow,
  after: SnapshotRow,
  key: string,
): NumPair | undefined {
  return sharedSectionAggregatePair(
    before,
    after,
    SCENARIO_SECTION,
    key,
    "sum",
  );
}

function pairNum(
  pair: readonly [SnapshotRow, SnapshotRow] | undefined,
  key: string,
): NumPair | undefined {
  if (!pair) return undefined;
  const b = fieldNum(pair[0], key);
  const a = fieldNum(pair[1], key);
  return b !== undefined && a !== undefined ? [b, a] : undefined;
}

function sharedFilteredRow(
  before: SnapshotRow,
  after: SnapshotRow,
  sectionKey: string,
  predicate: (row: SnapshotRow) => boolean,
  keyOf: (row: SnapshotRow) => string,
  rankOf: (row: SnapshotRow) => number,
): readonly [SnapshotRow, SnapshotRow] | undefined {
  return largestSharedRow(
    asRecords(field(before, sectionKey)).filter(predicate),
    asRecords(field(after, sectionKey)).filter(predicate),
    keyOf,
    rankOf,
  );
}

export function sharedSettledReloadPair(
  before: SnapshotRow,
  after: SnapshotRow,
  key: string,
): NumPair | undefined {
  return pairNum(
    sharedFilteredRow(
      before,
      after,
      "reload",
      (r) => field(r, "reload") === "settled",
      (r) => `${fieldNum(r, "documents") ?? 0}:${fieldNum(r, "folders") ?? 0}`,
      (r) =>
        (fieldNum(r, "documents") ?? 0) * 1_000_000 +
        (fieldNum(r, "folders") ?? 0),
    ),
    key,
  );
}

export function sharedRealtimePair(
  before: SnapshotRow,
  after: SnapshotRow,
  key: string,
): NumPair | undefined {
  return pairNum(
    sharedFilteredRow(
      before,
      after,
      "realtime",
      (r) => field(r, "pass") === "declaration",
      (r) => `${fieldNum(r, "size") ?? 0}`,
      (r) => fieldNum(r, "size") ?? 0,
    ),
    key,
  );
}

export function sharedRotationPair(
  before: SnapshotRow,
  after: SnapshotRow,
  phase: string,
  key: string,
  skipOneRequestDiff = false,
): NumPair | undefined {
  const pair = sharedFilteredRow(
    before,
    after,
    "rotations",
    (r) => field(r, "phase") === phase,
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
  before: SnapshotRow,
  after: SnapshotRow,
  phase: string,
  key: string,
): NumPair | undefined {
  return pairNum(
    sharedFilteredRow(
      before,
      after,
      "baselines",
      (r) => field(r, "phase") === phase,
      (r) => `${fieldNum(r, "sizeMiB") ?? 0}:${field(r, "race") === true}`,
      (r) =>
        (fieldNum(r, "sizeMiB") ?? 0) * 10 +
        (field(r, "race") === true ? 1 : 0),
    ),
    key,
  );
}

export function sharedHydrationPair(
  before: SnapshotRow,
  after: SnapshotRow,
  key: string,
): NumPair | undefined {
  return pairNum(
    sharedFilteredRow(
      before,
      after,
      "hydration",
      (r) => (fieldNum(r, "documents") ?? 0) === 0,
      (r) =>
        `${fieldNum(r, "folders") ?? 0}:${fieldNum(r, "fanout") ?? 0}:${fieldNum(r, "latencyMs") ?? 0}`,
      (r) =>
        (fieldNum(r, "folders") ?? 0) * 100_000_000 +
        (fieldNum(r, "fanout") ?? 0) * 100_000 +
        (fieldNum(r, "latencyMs") ?? 0),
    ),
    key,
  );
}
