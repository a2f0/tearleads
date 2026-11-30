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
import type { MetricDescriptor } from "./metricDescriptor";

/**
 * The scaled probes' rows of the scorecard: one actor, so exact counts. The
 * bytes PostgreSQL returned are here because a read that selects a wider row
 * moves them and no statement count: epoch 3 caught a signer read that had
 * grown an unread public key only through the hub's bytes.
 */
export const probeMetricDescriptors: readonly MetricDescriptor[] = [
  {
    key: "reload.settled.requests",
    dimension: "Reload",
    label: "Settled reload requests (shared max tier)",
    unit: "reqs",
    direction: "lower-is-better",
    noiseThresholdPct: 0,
    pick: (s) => settledReloadRow(s)?.medianRequests,
    pickPair: (b, a) => {
      const pair = sharedSettledReload(b, a);
      return pair
        ? [pair[0].medianRequests, pair[1].medianRequests]
        : undefined;
    },
  },
  {
    key: "reload.settled.responseBytes",
    dimension: "Reload",
    label: "Settled reload response bytes",
    unit: "B",
    direction: "lower-is-better",
    noiseThresholdPct: 0.5,
    pick: (s) => settledReloadRow(s)?.medianResponseBytes,
    pickPair: (b, a) => {
      const pair = sharedSettledReload(b, a);
      const before = pair?.[0].medianResponseBytes;
      const after = pair?.[1].medianResponseBytes;
      return before !== undefined && after !== undefined
        ? [before, after]
        : undefined;
    },
  },
  {
    key: "reload.settled.pgBytesReturned",
    dimension: "Reload",
    label: "Settled reload PG bytes returned",
    unit: "B",
    direction: "lower-is-better",
    // A repeat of one revision moved this by two bytes in 587,356.
    noiseThresholdPct: 0.1,
    pick: (s) => settledReloadRow(s)?.medianPgBytesReturned,
    pickPair: (b, a) => {
      const pair = sharedSettledReload(b, a);
      const before = pair?.[0].medianPgBytesReturned;
      const after = pair?.[1].medianPgBytesReturned;
      return before !== undefined && after !== undefined
        ? [before, after]
        : undefined;
    },
  },
  {
    key: "reload.settled.apiStatements",
    dimension: "Reload",
    label: "Settled reload API statements",
    unit: "stmts",
    direction: "lower-is-better",
    noiseThresholdPct: 0,
    pick: (s) => settledReloadRow(s)?.medianApiStatements,
    pickPair: (b, a) => {
      const pair = sharedSettledReload(b, a);
      return pair
        ? [pair[0].medianApiStatements, pair[1].medianApiStatements]
        : undefined;
    },
  },
  {
    key: "reload.settled.clientStatements",
    dimension: "Reload",
    label: "Settled reload client SQLite",
    unit: "stmts",
    direction: "lower-is-better",
    noiseThresholdPct: 0,
    pick: (s) => settledReloadRow(s)?.medianClientStatements,
    pickPair: (b, a) => {
      const pair = sharedSettledReload(b, a);
      return pair
        ? [pair[0].medianClientStatements, pair[1].medianClientStatements]
        : undefined;
    },
  },
  {
    key: "realtime.declaration.statements",
    dimension: "Realtime",
    label: "Realtime hub auth statements",
    unit: "stmts",
    direction: "lower-is-better",
    noiseThresholdPct: 0,
    pick: (s) => largestRealtimeDeclaration(s)?.statements,
    pickPair: (b, a) => {
      const pair = sharedRealtimeDeclaration(b, a);
      return pair ? [pair[0].statements, pair[1].statements] : undefined;
    },
  },
  {
    key: "realtime.declaration.bytesReturned",
    dimension: "Realtime",
    label: "Realtime hub auth PG bytes",
    unit: "B",
    direction: "lower-is-better",
    noiseThresholdPct: 0.5,
    pick: (s) => largestRealtimeDeclaration(s)?.bytesReturned,
    pickPair: (b, a) => {
      const pair = sharedRealtimeDeclaration(b, a);
      return pair ? [pair[0].bytesReturned, pair[1].bytesReturned] : undefined;
    },
  },
  {
    key: "rotations.groupShrink.pgStatements",
    dimension: "Rotations",
    label: "Rotation group-shrink PG statements",
    unit: "stmts",
    direction: "lower-is-better",
    noiseThresholdPct: 0.5,
    pick: (s) => largestRotationPhase(s, "group-shrink")?.medianPgStatements,
    pickPair: (b, a) => {
      const pair = sharedRotationPhase(b, a, "group-shrink");
      return pair
        ? [pair[0].medianPgStatements, pair[1].medianPgStatements]
        : undefined;
    },
  },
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
    pick: (s) =>
      largestRotationPhase(s, "fresh-reader-hydration")?.medianRequests,
    pickPair: (b, a) => {
      const pair = sharedRotationPhase(b, a, "fresh-reader-hydration");
      return pair
        ? [pair[0].medianRequests, pair[1].medianRequests]
        : undefined;
    },
  },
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
    pick: (s) =>
      largestRotationPhase(s, "fresh-reader-hydration")?.medianPgBytesReturned,
    pickPair: (b, a) => {
      const pair = sharedRotationPhase(b, a, "fresh-reader-hydration");
      if (!pair) return undefined;
      if (Math.abs(pair[0].medianRequests - pair[1].medianRequests) === 1) {
        return undefined;
      }
      const before = pair[0].medianPgBytesReturned;
      const after = pair[1].medianPgBytesReturned;
      return before !== undefined && after !== undefined
        ? [before, after]
        : undefined;
    },
  },
  {
    key: "baselines.firstUnlink.pgStatements",
    dimension: "Baselines",
    label: "Baseline first-unlink PG statements",
    unit: "stmts",
    direction: "lower-is-better",
    noiseThresholdPct: 1.5,
    pick: (s) =>
      largestBaselinePhase(s, "first-unlink-rotate")?.medianPgStatements,
    pickPair: (b, a) => {
      const pair = sharedBaselinePhase(b, a, "first-unlink-rotate");
      return pair
        ? [pair[0].medianPgStatements, pair[1].medianPgStatements]
        : undefined;
    },
  },
  {
    key: "hydration.coldPull.requests",
    dimension: "Hydration",
    label: "Cold folder pull requests",
    unit: "reqs",
    direction: "lower-is-better",
    noiseThresholdPct: 1,
    pick: (s) => largestHydrationRow(s)?.medianRequests,
    pickPair: (b, a) => {
      const pair = sharedHydrationRow(b, a);
      return pair
        ? [pair[0].medianRequests, pair[1].medianRequests]
        : undefined;
    },
  },
  {
    key: "hydration.coldPull.serialRequests",
    dimension: "Hydration",
    label: "Cold folder pull serial requests",
    unit: "reqs",
    direction: "lower-is-better",
    noiseThresholdPct: 2,
    pick: (s) => largestHydrationRow(s)?.medianSerialRequests,
    pickPair: (b, a) => {
      const pair = sharedHydrationRow(b, a);
      return pair
        ? [pair[0].medianSerialRequests, pair[1].medianSerialRequests]
        : undefined;
    },
  },
  {
    key: "hydration.coldPull.totalMs",
    dimension: "Hydration",
    label: "Cold folder pull wall time (300ms RTT)",
    unit: "ms",
    direction: "lower-is-better",
    noiseThresholdPct: 3,
    pick: (s) => largestHydrationRow(s)?.medianTotalMs,
    pickPair: (b, a) => {
      const pair = sharedHydrationRow(b, a);
      return pair ? [pair[0].medianTotalMs, pair[1].medianTotalMs] : undefined;
    },
  },
  {
    key: "hydration.coldPull.responseBytes",
    dimension: "Hydration",
    label: "Cold folder pull HTTP response bytes",
    unit: "B",
    direction: "lower-is-better",
    noiseThresholdPct: 0.5,
    pick: (s) => largestHydrationRow(s)?.medianResponseBytes,
    pickPair: (b, a) => {
      const pair = sharedHydrationRow(b, a);
      return pair
        ? [pair[0].medianResponseBytes, pair[1].medianResponseBytes]
        : undefined;
    },
  },
  {
    key: "hydration.coldPull.pgStatements",
    dimension: "Hydration",
    label: "Cold folder pull PG statements",
    unit: "stmts",
    direction: "lower-is-better",
    noiseThresholdPct: 0.5,
    pick: (s) => largestHydrationRow(s)?.medianPgStatements,
    pickPair: (b, a) => {
      const pair = sharedHydrationRow(b, a);
      return pair
        ? [pair[0].medianPgStatements, pair[1].medianPgStatements]
        : undefined;
    },
  },
  {
    key: "hydration.coldPull.pgBytesReturned",
    dimension: "Hydration",
    label: "Cold folder pull PG bytes returned",
    unit: "B",
    direction: "lower-is-better",
    noiseThresholdPct: 0.5,
    pick: (s) => largestHydrationRow(s)?.medianPgBytesReturned,
    pickPair: (b, a) => {
      const pair = sharedHydrationRow(b, a);
      return pair
        ? [pair[0].medianPgBytesReturned, pair[1].medianPgBytesReturned]
        : undefined;
    },
  },
  {
    key: "hydration.coldPull.localStatements",
    dimension: "Hydration",
    label: "Cold folder pull client SQLite",
    unit: "stmts",
    direction: "lower-is-better",
    noiseThresholdPct: 0.5,
    pick: (s) => largestHydrationRow(s)?.medianLocalStatements,
    pickPair: (b, a) => {
      const pair = sharedHydrationRow(b, a);
      return pair
        ? [pair[0].medianLocalStatements, pair[1].medianLocalStatements]
        : undefined;
    },
  },
];
