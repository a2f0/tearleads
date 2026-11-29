import {
  largestBaselinePhase,
  largestRealtimeDeclaration,
  largestRotationPhase,
  settledReloadRow,
  sharedBaselinePhase,
  sharedRealtimeDeclaration,
  sharedRotationPhase,
  sharedSettledReload,
} from "./descriptorPickers";
import type { MetricDescriptor } from "./metricDescriptor";

/** The scaled probes' rows of the scorecard: one actor, so exact counts. */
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
];
