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
  readonly pickPair?: (
    before: Record<string, unknown>,
    after: Record<string, unknown>,
  ) => readonly [number, number] | undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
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

function pickBestRecord(
  items: unknown,
  compare: (
    left: Record<string, unknown>,
    right: Record<string, unknown>,
  ) => number,
  filter?: (item: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  if (!Array.isArray(items)) return undefined;
  const matched: Record<string, unknown>[] = [];
  for (const entry of items) {
    if (!isRecord(entry)) continue;
    if (filter && !filter(entry)) continue;
    matched.push(entry);
  }
  if (matched.length === 0) return undefined;
  return matched.sort(compare)[0];
}

export function field(
  row: Record<string, unknown> | undefined,
  key: string,
): unknown {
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
  return pickBestRecord(
    field(snapshot, "reload"),
    (left, right) =>
      (fieldNum(right, "documents") ?? -1) -
        (fieldNum(left, "documents") ?? -1) ||
      (fieldNum(right, "folders") ?? -1) - (fieldNum(left, "folders") ?? -1),
    (row) => field(row, "reload") === "settled",
  );
}

export function largestRealtimeRow(
  snapshot: Record<string, unknown>,
): Record<string, unknown> | undefined {
  return pickBestRecord(
    field(snapshot, "realtime"),
    (left, right) =>
      (fieldNum(right, "size") ?? -1) - (fieldNum(left, "size") ?? -1),
    (row) => field(row, "pass") === "declaration",
  );
}

export function largestRotationRow(
  snapshot: Record<string, unknown>,
  phase: string,
): Record<string, unknown> | undefined {
  return pickBestRecord(
    field(snapshot, "rotations"),
    (left, right) =>
      (fieldNum(right, "rotations") ?? -1) -
        (fieldNum(left, "rotations") ?? -1) ||
      (fieldNum(right, "depth") ?? -1) - (fieldNum(left, "depth") ?? -1),
    (row) => field(row, "phase") === phase,
  );
}

export function largestBaselineRow(
  snapshot: Record<string, unknown>,
  phase: string,
): Record<string, unknown> | undefined {
  return pickBestRecord(
    field(snapshot, "baselines"),
    (left, right) =>
      (fieldNum(right, "sizeMiB") ?? -1) - (fieldNum(left, "sizeMiB") ?? -1) ||
      Number(field(right, "race") === true) -
        Number(field(left, "race") === true),
    (row) => field(row, "phase") === phase,
  );
}

export function largestHydrationRow(
  snapshot: Record<string, unknown>,
): Record<string, unknown> | undefined {
  return pickBestRecord(
    field(snapshot, "hydration"),
    (left, right) =>
      (fieldNum(right, "folders") ?? -1) - (fieldNum(left, "folders") ?? -1) ||
      (fieldNum(right, "fanout") ?? -1) - (fieldNum(left, "fanout") ?? -1) ||
      (fieldNum(right, "latencyMs") ?? -1) -
        (fieldNum(left, "latencyMs") ?? -1),
    (row) => (fieldNum(row, "documents") ?? 0) === 0,
  );
}
