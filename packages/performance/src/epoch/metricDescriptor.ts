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
