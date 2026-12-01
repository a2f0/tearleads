/**
 * Shared metric descriptor types and safe snapshot field pickers for
 * `packages/metrics`. Kept free of `as` casts to satisfy `lint:package-assertions`.
 */

export type MetricDirection = "lower-is-better" | "neutral";

export type DimensionName =
  | "Wire"
  | "API DB"
  | "Client SQLite"
  | "Scenarios"
  | "Hydration"
  | "Reload"
  | "Rotations"
  | "Realtime"
  | "Baselines"
  | "Plans"
  | "Schema";

export const DIMENSION_ORDER: readonly DimensionName[] = [
  "Wire",
  "API DB",
  "Client SQLite",
  "Scenarios",
  "Hydration",
  "Reload",
  "Rotations",
  "Realtime",
  "Baselines",
  "Plans",
  "Schema",
];

export interface MetricSpec {
  readonly key: string;
  readonly dimension: DimensionName;
  readonly label: string;
  readonly shortLabel: string;
  readonly unit: string;
  readonly direction: MetricDirection;
  readonly noiseThresholdPct: number;
  readonly headline?: boolean;
  readonly pick: (snapshot: Record<string, unknown>) => number | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function getNested(
  root: Record<string, unknown>,
  path: readonly string[],
): unknown {
  let cursor: unknown = root;
  for (const segment of path) {
    if (!isRecord(cursor)) return undefined;
    cursor = cursor[segment];
  }
  return cursor;
}

export function nestedNum(
  root: Record<string, unknown>,
  path: readonly string[],
): number | undefined {
  return num(getNested(root, path));
}

function pickRecordByMax(
  items: unknown,
  score: (item: Record<string, unknown>) => number,
  filter?: (item: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  if (!Array.isArray(items)) return undefined;
  let best: Record<string, unknown> | undefined;
  let bestScore = -Infinity;
  for (const entry of items) {
    if (!isRecord(entry)) continue;
    if (filter && !filter(entry)) continue;
    const value = score(entry);
    if (value >= bestScore) {
      bestScore = value;
      best = entry;
    }
  }
  return best;
}

function field(row: Record<string, unknown> | undefined, key: string): unknown {
  return row ? row[key] : undefined;
}

export function fieldNum(
  row: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  return num(field(row, key));
}

export function settledReloadRow(
  snapshot: Record<string, unknown>,
): Record<string, unknown> | undefined {
  return pickRecordByMax(
    field(snapshot, "reload"),
    (row) => fieldNum(row, "documents") ?? -1,
    (row) => field(row, "reload") === "settled",
  );
}

export function largestRealtimeRow(
  snapshot: Record<string, unknown>,
): Record<string, unknown> | undefined {
  return pickRecordByMax(
    field(snapshot, "realtime"),
    (row) => fieldNum(row, "size") ?? -1,
    (row) => field(row, "pass") === "declaration",
  );
}

export function largestRotationRow(
  snapshot: Record<string, unknown>,
  phase: string,
): Record<string, unknown> | undefined {
  return pickRecordByMax(
    field(snapshot, "rotations"),
    (row) => fieldNum(row, "rotations") ?? -1,
    (row) => field(row, "phase") === phase,
  );
}

export function largestBaselineRow(
  snapshot: Record<string, unknown>,
  phase: string,
): Record<string, unknown> | undefined {
  return pickRecordByMax(
    field(snapshot, "baselines"),
    (row) => fieldNum(row, "sizeMiB") ?? -1,
    (row) => field(row, "phase") === phase && field(row, "race") !== true,
  );
}

export function largestHydrationRow(
  snapshot: Record<string, unknown>,
): Record<string, unknown> | undefined {
  return pickRecordByMax(
    field(snapshot, "hydration"),
    (row) =>
      (fieldNum(row, "folders") ?? 0) * 100_000 +
      (fieldNum(row, "documents") ?? 0),
  );
}
