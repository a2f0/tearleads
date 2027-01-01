import {
  largestBaselinePhase,
  largestHydrationRow,
  largestRealtimeDeclaration,
  largestRotationPhase,
  settledReloadRow,
  sharedBaselinePhase,
  sharedHydrationRow,
  sharedRealtimeDeclaration,
  sharedRotationPhase,
  sharedSettledReload,
} from "./descriptorPickers";
import {
  type MetricDescriptor,
  type MetricDescriptorMeta,
  type MetricDimension,
  pairedRowDescriptor,
} from "./metricDescriptor";
import type { EpochSnapshot } from "./schema";

type NumericKey<TRow> = {
  [K in keyof TRow]-?: NonNullable<TRow[K]> extends number ? K : never;
}[keyof TRow];

function probeMetric<TRow>(
  dimension: MetricDimension,
  pickRow: (snapshot: EpochSnapshot) => TRow | undefined,
  pickShared: (
    before: EpochSnapshot,
    after: EpochSnapshot,
  ) => readonly [TRow, TRow] | undefined,
) {
  return (
    meta: Omit<MetricDescriptorMeta, "dimension">,
    field: NumericKey<TRow>,
    skipPair?: (beforeRow: TRow, afterRow: TRow) => boolean,
  ): MetricDescriptor =>
    pairedRowDescriptor(
      { ...meta, dimension },
      pickRow,
      pickShared,
      (row) => {
        const value = row[field];
        return typeof value === "number" ? value : undefined;
      },
      skipPair,
    );
}

const reloadMetric = probeMetric(
  "Reload",
  settledReloadRow,
  sharedSettledReload,
);
const realtimeMetric = probeMetric(
  "Realtime",
  largestRealtimeDeclaration,
  sharedRealtimeDeclaration,
);
const groupShrinkMetric = probeMetric(
  "Rotations",
  (s) => largestRotationPhase(s, "group-shrink"),
  (b, a) => sharedRotationPhase(b, a, "group-shrink"),
);
const freshReaderMetric = probeMetric(
  "Rotations",
  (s) => largestRotationPhase(s, "fresh-reader-hydration"),
  (b, a) => sharedRotationPhase(b, a, "fresh-reader-hydration"),
);
const firstUnlinkMetric = probeMetric(
  "Baselines",
  (s) => largestBaselinePhase(s, "first-unlink-rotate"),
  (b, a) => sharedBaselinePhase(b, a, "first-unlink-rotate"),
);
const hydrationMetric = probeMetric(
  "Hydration",
  largestHydrationRow,
  sharedHydrationRow,
);

/**
 * The scaled probes' rows of the scorecard: one actor, so exact counts. The
 * bytes PostgreSQL returned are here because a read that selects a wider row
 * moves them and no statement count: epoch 3 caught a signer read that had
 * grown an unread public key only through the hub's bytes.
 *
 * Keep explicit `key`, `direction`, and `noiseThresholdPct` literal properties
 * on each entry: `packages/metrics/src/epochs/epochs.test.ts` parses them from
 * source to verify lockstep parity without cross-package TypeScript imports.
 */
export const probeMetricDescriptors: readonly MetricDescriptor[] = [
  reloadMetric(
    {
      key: "reload.settled.requests",
      label: "Settled reload requests (shared max tier)",
      unit: "reqs",
      direction: "lower-is-better",
      noiseThresholdPct: 0,
    },
    "medianRequests",
  ),
  reloadMetric(
    {
      key: "reload.settled.responseBytes",
      label: "Settled reload response bytes",
      unit: "B",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    "medianResponseBytes",
  ),
  reloadMetric(
    {
      key: "reload.settled.pgBytesReturned",
      label: "Settled reload PG bytes returned",
      unit: "B",
      direction: "lower-is-better",
      // A repeat of one revision moved this by two bytes in 587,356.
      noiseThresholdPct: 0.1,
    },
    "medianPgBytesReturned",
  ),
  reloadMetric(
    {
      key: "reload.settled.apiStatements",
      label: "Settled reload API statements",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 0,
    },
    "medianApiStatements",
  ),
  reloadMetric(
    {
      key: "reload.settled.clientStatements",
      label: "Settled reload client SQLite",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 0,
    },
    "medianClientStatements",
  ),
  realtimeMetric(
    {
      key: "realtime.declaration.statements",
      label: "Realtime hub auth statements",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 0,
    },
    "statements",
  ),
  realtimeMetric(
    {
      key: "realtime.declaration.bytesReturned",
      label: "Realtime hub auth PG bytes",
      unit: "B",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    "bytesReturned",
  ),
  groupShrinkMetric(
    {
      key: "rotations.groupShrink.pgStatements",
      label: "Rotation group-shrink PG statements",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    "medianPgStatements",
  ),
  freshReaderMetric(
    {
      key: "rotations.freshReader.requests",
      label: "Rotation fresh-reader requests",
      unit: "reqs",
      direction: "lower-is-better",
      // The hydration takes one of two orderings from run to run: in two of
      // four runs of one revision it read the organization policy once more
      // (58 requests, not 57). One request is that ordering; two are a change.
      // The percentage says that only near this count: one request of 57 is
      // 1.8% and two are 3.5%.
      noiseThresholdPct: 2,
    },
    "medianRequests",
  ),
  freshReaderMetric(
    {
      key: "rotations.freshReader.pgBytesReturned",
      label: "Rotation fresh-reader PG bytes returned",
      unit: "B",
      direction: "lower-is-better",
      // The largest read path a probe drives: a repeat of one ordering moved
      // it 0.003%. The extra policy read of the other ordering returns 45 KB
      // (0.32%), so two snapshots one request apart are two orderings and are
      // not compared; the row above shows them. Any other difference in
      // requests is a change, and its bytes are compared.
      noiseThresholdPct: 0.1,
    },
    "medianPgBytesReturned",
    (beforeRow, afterRow) =>
      Math.abs(beforeRow.medianRequests - afterRow.medianRequests) === 1,
  ),
  firstUnlinkMetric(
    {
      key: "baselines.firstUnlink.pgStatements",
      label: "Baseline first-unlink PG statements",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 1.5,
    },
    "medianPgStatements",
  ),
  hydrationMetric(
    {
      key: "hydration.coldPull.requests",
      label: "Cold folder pull requests",
      unit: "reqs",
      direction: "lower-is-better",
      noiseThresholdPct: 1,
    },
    "medianRequests",
  ),
  hydrationMetric(
    {
      key: "hydration.coldPull.serialRequests",
      label: "Cold folder pull serial requests",
      unit: "reqs",
      direction: "lower-is-better",
      noiseThresholdPct: 2,
    },
    "medianSerialRequests",
  ),
  hydrationMetric(
    {
      key: "hydration.coldPull.totalMs",
      label: "Cold folder pull wall time",
      unit: "ms",
      direction: "lower-is-better",
      noiseThresholdPct: 10,
    },
    "medianTotalMs",
  ),
  hydrationMetric(
    {
      key: "hydration.coldPull.responseBytes",
      label: "Cold folder pull HTTP response bytes",
      unit: "B",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    "medianResponseBytes",
  ),
  hydrationMetric(
    {
      key: "hydration.coldPull.pgStatements",
      label: "Cold folder pull PG statements",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    "medianPgStatements",
  ),
  hydrationMetric(
    {
      key: "hydration.coldPull.pgBytesReturned",
      label: "Cold folder pull PG bytes returned",
      unit: "B",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    "medianPgBytesReturned",
  ),
  hydrationMetric(
    {
      key: "hydration.coldPull.localStatements",
      label: "Cold folder pull client SQLite",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    "medianLocalStatements",
  ),
];
