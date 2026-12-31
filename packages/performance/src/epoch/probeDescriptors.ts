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
import { type MetricDescriptor, pairedRowDescriptor } from "./metricDescriptor";
import type {
  EpochHydrationRow,
  EpochRealtimeRow,
  EpochReloadRow,
} from "./schema";

type RowFieldSpec<TRow> = readonly [
  key: string,
  label: string,
  unit: string,
  noiseThresholdPct: number,
  pickField: (row: TRow) => number | undefined,
];

const reloadSpecs: readonly RowFieldSpec<EpochReloadRow>[] = [
  [
    "reload.settled.requests",
    "Settled reload requests (shared max tier)",
    "reqs",
    0,
    (r) => r.medianRequests,
  ],
  [
    "reload.settled.responseBytes",
    "Settled reload response bytes",
    "B",
    0.5,
    (r) => r.medianResponseBytes,
  ],
  // A repeat of one revision moved this by two bytes in 587,356.
  [
    "reload.settled.pgBytesReturned",
    "Settled reload PG bytes returned",
    "B",
    0.1,
    (r) => r.medianPgBytesReturned,
  ],
  [
    "reload.settled.apiStatements",
    "Settled reload API statements",
    "stmts",
    0,
    (r) => r.medianApiStatements,
  ],
  [
    "reload.settled.clientStatements",
    "Settled reload client SQLite",
    "stmts",
    0,
    (r) => r.medianClientStatements,
  ],
];

const realtimeSpecs: readonly RowFieldSpec<EpochRealtimeRow>[] = [
  [
    "realtime.declaration.statements",
    "Realtime hub auth statements",
    "stmts",
    0,
    (r) => r.statements,
  ],
  [
    "realtime.declaration.bytesReturned",
    "Realtime hub auth PG bytes",
    "B",
    0.5,
    (r) => r.bytesReturned,
  ],
];

const hydrationSpecs: readonly RowFieldSpec<EpochHydrationRow>[] = [
  [
    "hydration.coldPull.requests",
    "Cold folder pull requests",
    "reqs",
    1,
    (r) => r.medianRequests,
  ],
  [
    "hydration.coldPull.serialRequests",
    "Cold folder pull serial requests",
    "reqs",
    2,
    (r) => r.medianSerialRequests,
  ],
  [
    "hydration.coldPull.totalMs",
    "Cold folder pull wall time",
    "ms",
    10,
    (r) => r.medianTotalMs,
  ],
  [
    "hydration.coldPull.responseBytes",
    "Cold folder pull HTTP response bytes",
    "B",
    0.5,
    (r) => r.medianResponseBytes,
  ],
  [
    "hydration.coldPull.pgStatements",
    "Cold folder pull PG statements",
    "stmts",
    0.5,
    (r) => r.medianPgStatements,
  ],
  [
    "hydration.coldPull.pgBytesReturned",
    "Cold folder pull PG bytes returned",
    "B",
    0.5,
    (r) => r.medianPgBytesReturned,
  ],
  [
    "hydration.coldPull.localStatements",
    "Cold folder pull client SQLite",
    "stmts",
    0.5,
    (r) => r.medianLocalStatements,
  ],
];

/**
 * The scaled probes' rows of the scorecard: one actor, so exact counts. The
 * bytes PostgreSQL returned are here because a read that selects a wider row
 * moves them and no statement count: epoch 3 caught a signer read that had
 * grown an unread public key only through the hub's bytes.
 */
export const probeMetricDescriptors: readonly MetricDescriptor[] = [
  ...reloadSpecs.map(([key, label, unit, noiseThresholdPct, pickField]) =>
    pairedRowDescriptor(
      { key, dimension: "Reload", label, unit, noiseThresholdPct },
      settledReloadRow,
      sharedSettledReload,
      pickField,
    ),
  ),
  ...realtimeSpecs.map(([key, label, unit, noiseThresholdPct, pickField]) =>
    pairedRowDescriptor(
      { key, dimension: "Realtime", label, unit, noiseThresholdPct },
      largestRealtimeDeclaration,
      sharedRealtimeDeclaration,
      pickField,
    ),
  ),
  pairedRowDescriptor(
    {
      key: "rotations.groupShrink.pgStatements",
      dimension: "Rotations",
      label: "Rotation group-shrink PG statements",
      unit: "stmts",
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
      noiseThresholdPct: 1.5,
    },
    (s) => largestBaselinePhase(s, "first-unlink-rotate"),
    (b, a) => sharedBaselinePhase(b, a, "first-unlink-rotate"),
    (r) => r.medianPgStatements,
  ),
  ...hydrationSpecs.map(([key, label, unit, noiseThresholdPct, pickField]) =>
    pairedRowDescriptor(
      { key, dimension: "Hydration", label, unit, noiseThresholdPct },
      largestHydrationRow,
      sharedHydrationRow,
      pickField,
    ),
  ),
];
