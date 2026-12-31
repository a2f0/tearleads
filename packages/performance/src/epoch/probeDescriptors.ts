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
  pairedRowDescriptor,
} from "./metricDescriptor";
import type {
  EpochHydrationRow,
  EpochRealtimeRow,
  EpochReloadRow,
} from "./schema";

function reloadMetric(
  meta: Omit<MetricDescriptorMeta, "dimension">,
  pickField: (row: EpochReloadRow) => number | undefined,
): MetricDescriptor {
  return pairedRowDescriptor(
    { ...meta, dimension: "Reload" },
    settledReloadRow,
    sharedSettledReload,
    pickField,
  );
}

function realtimeMetric(
  meta: Omit<MetricDescriptorMeta, "dimension">,
  pickField: (row: EpochRealtimeRow) => number | undefined,
): MetricDescriptor {
  return pairedRowDescriptor(
    { ...meta, dimension: "Realtime" },
    largestRealtimeDeclaration,
    sharedRealtimeDeclaration,
    pickField,
  );
}

function hydrationMetric(
  meta: Omit<MetricDescriptorMeta, "dimension">,
  pickField: (row: EpochHydrationRow) => number | undefined,
): MetricDescriptor {
  return pairedRowDescriptor(
    { ...meta, dimension: "Hydration" },
    largestHydrationRow,
    sharedHydrationRow,
    pickField,
  );
}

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
    (r) => r.medianRequests,
  ),
  reloadMetric(
    {
      key: "reload.settled.responseBytes",
      label: "Settled reload response bytes",
      unit: "B",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    (r) => r.medianResponseBytes,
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
    (r) => r.medianPgBytesReturned,
  ),
  reloadMetric(
    {
      key: "reload.settled.apiStatements",
      label: "Settled reload API statements",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 0,
    },
    (r) => r.medianApiStatements,
  ),
  reloadMetric(
    {
      key: "reload.settled.clientStatements",
      label: "Settled reload client SQLite",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 0,
    },
    (r) => r.medianClientStatements,
  ),
  realtimeMetric(
    {
      key: "realtime.declaration.statements",
      label: "Realtime hub auth statements",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 0,
    },
    (r) => r.statements,
  ),
  realtimeMetric(
    {
      key: "realtime.declaration.bytesReturned",
      label: "Realtime hub auth PG bytes",
      unit: "B",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    (r) => r.bytesReturned,
  ),
  pairedRowDescriptor(
    {
      key: "rotations.groupShrink.pgStatements",
      dimension: "Rotations",
      label: "Rotation group-shrink PG statements",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    (s) => largestRotationPhase(s, "group-shrink"),
    (b, a) => sharedRotationPhase(b, a, "group-shrink"),
    (r) => r.medianPgStatements,
  ),
  pairedRowDescriptor(
    {
      key: "rotations.freshReader.requests",
      dimension: "Rotations",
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
    (s) => largestRotationPhase(s, "fresh-reader-hydration"),
    (b, a) => sharedRotationPhase(b, a, "fresh-reader-hydration"),
    (r) => r.medianRequests,
  ),
  pairedRowDescriptor(
    {
      key: "rotations.freshReader.pgBytesReturned",
      dimension: "Rotations",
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
    (s) => largestRotationPhase(s, "fresh-reader-hydration"),
    (b, a) => sharedRotationPhase(b, a, "fresh-reader-hydration"),
    (r) => r.medianPgBytesReturned,
    (beforeRow, afterRow) =>
      Math.abs(beforeRow.medianRequests - afterRow.medianRequests) === 1,
  ),
  pairedRowDescriptor(
    {
      key: "baselines.firstUnlink.pgStatements",
      dimension: "Baselines",
      label: "Baseline first-unlink PG statements",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 1.5,
    },
    (s) => largestBaselinePhase(s, "first-unlink-rotate"),
    (b, a) => sharedBaselinePhase(b, a, "first-unlink-rotate"),
    (r) => r.medianPgStatements,
  ),
  hydrationMetric(
    {
      key: "hydration.coldPull.requests",
      label: "Cold folder pull requests",
      unit: "reqs",
      direction: "lower-is-better",
      noiseThresholdPct: 1,
    },
    (r) => r.medianRequests,
  ),
  hydrationMetric(
    {
      key: "hydration.coldPull.serialRequests",
      label: "Cold folder pull serial requests",
      unit: "reqs",
      direction: "lower-is-better",
      noiseThresholdPct: 2,
    },
    (r) => r.medianSerialRequests,
  ),
  hydrationMetric(
    {
      key: "hydration.coldPull.totalMs",
      label: "Cold folder pull wall time",
      unit: "ms",
      direction: "lower-is-better",
      noiseThresholdPct: 10,
    },
    (r) => r.medianTotalMs,
  ),
  hydrationMetric(
    {
      key: "hydration.coldPull.responseBytes",
      label: "Cold folder pull HTTP response bytes",
      unit: "B",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    (r) => r.medianResponseBytes,
  ),
  hydrationMetric(
    {
      key: "hydration.coldPull.pgStatements",
      label: "Cold folder pull PG statements",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    (r) => r.medianPgStatements,
  ),
  hydrationMetric(
    {
      key: "hydration.coldPull.pgBytesReturned",
      label: "Cold folder pull PG bytes returned",
      unit: "B",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    (r) => r.medianPgBytesReturned,
  ),
  hydrationMetric(
    {
      key: "hydration.coldPull.localStatements",
      label: "Cold folder pull client SQLite",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    (r) => r.medianLocalStatements,
  ),
];
