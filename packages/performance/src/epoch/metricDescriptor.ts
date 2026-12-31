import type { EpochSnapshot } from "./schema";

export type MetricDimension =
  | "Schema"
  | "Wire"
  | "API DB"
  | "Client SQLite"
  | "Plans"
  | "Scenarios"
  | "Reload"
  | "Realtime"
  | "Rotations"
  | "Baselines"
  | "Hydration";

export interface MetricDescriptor {
  readonly key: string;
  readonly dimension: MetricDimension;
  readonly label: string;
  readonly unit: string;
  readonly direction: "lower-is-better" | "neutral";
  /**
   * Percentage delta below which the metric counts as unchanged, in every
   * comparison, earlier epochs' included. Zero for a count one actor makes
   * the same way every run. Canary and scenario counts vary with how
   * concurrent startup tasks interleave: each threshold is at least twice
   * what a repeat of one revision moved its metric (0.04% to 0.5%). Timings
   * follow machine load far past their thresholds (measurement-sweep.md).
   */
  readonly noiseThresholdPct: number;
  /** Single-snapshot picker for display scorecards. */
  readonly pick: (snapshot: EpochSnapshot) => number | null | undefined;
  /**
   * Optional pair-aware picker that aligns two snapshots on shared canary,
   * scenario, or scaling tiers so mismatched subsets are never compared directly.
   */
  readonly pickPair?: (
    before: EpochSnapshot,
    after: EpochSnapshot,
  ) => readonly [number, number] | undefined;
}

export interface MetricDescriptorMeta {
  readonly key: string;
  readonly dimension: MetricDimension;
  readonly label: string;
  readonly unit: string;
  readonly noiseThresholdPct: number;
  readonly direction?: "lower-is-better" | "neutral";
}

export function buildMetricDescriptor(
  meta: MetricDescriptorMeta,
  pick: MetricDescriptor["pick"],
  pickPair?: MetricDescriptor["pickPair"],
): MetricDescriptor {
  return {
    key: meta.key,
    dimension: meta.dimension,
    label: meta.label,
    unit: meta.unit,
    direction: meta.direction ?? "lower-is-better",
    noiseThresholdPct: meta.noiseThresholdPct,
    pick,
    ...(pickPair ? { pickPair } : {}),
  };
}

export function pairedRowDescriptor<TRow>(
  meta: MetricDescriptorMeta,
  pickRow: (snapshot: EpochSnapshot) => TRow | undefined,
  pickShared: (
    before: EpochSnapshot,
    after: EpochSnapshot,
  ) => readonly [TRow, TRow] | undefined,
  pickField: (row: TRow) => number | undefined,
  skipPair?: (beforeRow: TRow, afterRow: TRow) => boolean,
): MetricDescriptor {
  return buildMetricDescriptor(
    meta,
    (snapshot) => {
      const row = pickRow(snapshot);
      return row ? pickField(row) : undefined;
    },
    (before, after) => {
      const pair = pickShared(before, after);
      if (!pair || skipPair?.(pair[0], pair[1])) return undefined;
      const beforeVal = pickField(pair[0]);
      const afterVal = pickField(pair[1]);
      return beforeVal !== undefined && afterVal !== undefined
        ? [beforeVal, afterVal]
        : undefined;
    },
  );
}
