/**
 * Scaled-probe metric descriptors (Hydration, Reload, Rotations, Realtime,
 * Baselines) matching `packages/performance/src/epoch/probeDescriptors.ts`.
 */

import {
  type DimensionName,
  fieldNum,
  largestBaselineRow,
  largestHydrationRow,
  largestRealtimeRow,
  largestRotationRow,
  type MetricSpec,
  settledReloadRow,
} from "./epochMetricHelpers";
import {
  sharedBaselinePair,
  sharedHydrationPair,
  sharedRealtimePair,
  sharedRotationPair,
  sharedSettledReloadPair,
} from "./epochPairPickers";

type RowPicker = (
  snapshot: Record<string, unknown>,
) => Record<string, unknown> | undefined;
type PairPickerByField = (
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  fieldKey: string,
) => readonly [number, number] | undefined;

type ProbeFieldRow = readonly [
  key: string,
  fieldKey: string,
  label: string,
  shortLabel: string,
  unit: string,
  noiseThresholdPct: number,
  headline?: true,
];

function buildSingleProbeSpec(
  dimension: DimensionName,
  pickRow: RowPicker,
  pickPair: PairPickerByField,
  row: ProbeFieldRow,
): MetricSpec {
  const [key, fieldKey, label, shortLabel, unit, noiseThresholdPct, headline] =
    row;
  return {
    key,
    dimension,
    label,
    shortLabel,
    unit,
    direction: "lower-is-better",
    noiseThresholdPct,
    ...(headline ? { headline: true } : {}),
    pick: (s) => fieldNum(pickRow(s), fieldKey),
    pickPair: (b, a) => pickPair(b, a, fieldKey),
  };
}

function buildProbeFamily(
  dimension: DimensionName,
  pickRow: RowPicker,
  pickPair: PairPickerByField,
  rows: readonly ProbeFieldRow[],
): MetricSpec[] {
  return rows.map((row) =>
    buildSingleProbeSpec(dimension, pickRow, pickPair, row),
  );
}

type RotationRow = readonly [
  phase: string,
  row: ProbeFieldRow,
  skipOneRequestDiff?: boolean,
];

const ROTATION_ROWS: readonly RotationRow[] = [
  [
    "group-shrink",
    [
      "rotations.groupShrink.pgStatements",
      "medianPgStatements",
      "Rotation group-shrink PG statements",
      "Shrink PG SQL",
      "stmts",
      0.5,
    ],
  ],
  [
    "fresh-reader-hydration",
    [
      "rotations.freshReader.requests",
      "medianRequests",
      "Rotation fresh-reader requests",
      "Fresh-reader reqs",
      "reqs",
      2,
    ],
  ],
  [
    "fresh-reader-hydration",
    [
      "rotations.freshReader.pgBytesReturned",
      "medianPgBytesReturned",
      "Rotation fresh-reader PG bytes returned",
      "Fresh-reader PG B",
      "B",
      0.1,
    ],
    true,
  ],
];

const HYDRATION_ROWS: readonly ProbeFieldRow[] = [
  [
    "hydration.coldPull.requests",
    "medianRequests",
    "Cold folder pull requests",
    "Hydration reqs",
    "reqs",
    1,
    true,
  ],
  [
    "hydration.coldPull.serialRequests",
    "medianSerialRequests",
    "Cold folder pull serial requests",
    "Hydration serial",
    "reqs",
    2,
  ],
  [
    "hydration.coldPull.totalMs",
    "medianTotalMs",
    "Cold folder pull wall time",
    "Hydration wall ms",
    "ms",
    10,
    true,
  ],
  [
    "hydration.coldPull.responseBytes",
    "medianResponseBytes",
    "Cold folder pull HTTP response bytes",
    "Hydration HTTP B",
    "B",
    0.5,
  ],
  [
    "hydration.coldPull.pgStatements",
    "medianPgStatements",
    "Cold folder pull PG statements",
    "Hydration PG SQL",
    "stmts",
    0.5,
  ],
  [
    "hydration.coldPull.pgBytesReturned",
    "medianPgBytesReturned",
    "Cold folder pull PG bytes returned",
    "Hydration PG B",
    "B",
    0.5,
  ],
  [
    "hydration.coldPull.localStatements",
    "medianLocalStatements",
    "Cold folder pull client SQLite",
    "Hydration SQLite",
    "stmts",
    0.5,
  ],
];

const RELOAD_ROWS: readonly ProbeFieldRow[] = [
  [
    "reload.settled.requests",
    "medianRequests",
    "Settled reload requests",
    "Reload reqs",
    "reqs",
    0,
  ],
  [
    "reload.settled.responseBytes",
    "medianResponseBytes",
    "Settled reload response bytes",
    "Reload HTTP B",
    "B",
    0.5,
  ],
  [
    "reload.settled.pgBytesReturned",
    "medianPgBytesReturned",
    "Settled reload PG bytes returned",
    "Reload PG B",
    "B",
    0.1,
  ],
  [
    "reload.settled.apiStatements",
    "medianApiStatements",
    "Settled reload API statements",
    "Reload API SQL",
    "stmts",
    0,
  ],
  [
    "reload.settled.clientStatements",
    "medianClientStatements",
    "Settled reload client SQLite",
    "Reload SQLite",
    "stmts",
    0,
  ],
];

const REALTIME_ROWS: readonly ProbeFieldRow[] = [
  [
    "realtime.declaration.statements",
    "statements",
    "Realtime hub auth statements",
    "Hub auth SQL",
    "stmts",
    0,
  ],
  [
    "realtime.declaration.bytesReturned",
    "bytesReturned",
    "Realtime hub auth PG bytes",
    "Hub auth PG B",
    "B",
    0.5,
  ],
];

export const PROBE_METRIC_SPECS: readonly MetricSpec[] = [
  ...buildProbeFamily(
    "Hydration",
    largestHydrationRow,
    sharedHydrationPair,
    HYDRATION_ROWS,
  ),
  ...buildProbeFamily(
    "Reload",
    settledReloadRow,
    sharedSettledReloadPair,
    RELOAD_ROWS,
  ),
  // Rotations
  ...ROTATION_ROWS.map(([phase, row, skipOneRequestDiff]) =>
    buildSingleProbeSpec(
      "Rotations",
      (s) => largestRotationRow(s, phase),
      (b, a, k) => sharedRotationPair(b, a, phase, k, skipOneRequestDiff),
      row,
    ),
  ),
  ...buildProbeFamily(
    "Realtime",
    largestRealtimeRow,
    sharedRealtimePair,
    REALTIME_ROWS,
  ),
  buildSingleProbeSpec(
    "Baselines",
    (s) => largestBaselineRow(s, "first-unlink-rotate"),
    (b, a, k) => sharedBaselinePair(b, a, "first-unlink-rotate", k),
    [
      "baselines.firstUnlink.pgStatements",
      "medianPgStatements",
      "Baseline first-unlink PG statements",
      "Unlink PG SQL",
      "stmts",
      1.5,
    ],
  ),
];
