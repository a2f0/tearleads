import { describe, expect, test } from "bun:test";
import { METRIC_SPECS } from "./epochDescriptors";
import {
  matchingCanaryAggregatePair,
  sharedBaselinePair,
  sharedCanaryMaxPair,
  sharedRealtimePair,
  sharedRotationPair,
  sharedScenarioSumPair,
  sharedSettledReloadPair,
} from "./epochPairPickers";

const NO_PAIR_METRIC_KEYS = [
  "plans.seqScanQueries",
  "plans.sortQueries",
  "plans.materializeQueries",
  "inventory.postgres.tables",
  "inventory.postgres.indexes",
  "inventory.postgres.duplicateIndexes",
  "inventory.sqlite.totalTables",
  "inventory.openapi.unreadLeads",
  "inventory.canaries.driftedPhases",
] as const;

function makePairFixture(values: {
  lockHold: number;
  maxHoldA: number;
  maxHoldB: number;
  reverseCanaries?: boolean;
  scenarioReqs: number;
  reloadReqs: number;
  extraColdReload?: boolean;
  realtimeStmts: number;
  extraSteadyRealtime?: boolean;
  rotationReqs: number;
  rotationPgBytes: number;
  baselinePgStmts: number;
}) {
  const byCanary = [
    { canary: "a", clientSqlMaxHoldMs: values.maxHoldA },
    { canary: "b", clientSqlMaxHoldMs: values.maxHoldB },
  ];
  return {
    canaries: {
      canaryCount: 2,
      apiLockHoldStatements: values.lockHold,
      byCanary: values.reverseCanaries ? byCanary.reverse() : byCanary,
    },
    scenarios: { scenarioCount: 2, requests: values.scenarioReqs },
    reload: [
      ...(values.extraColdReload
        ? [{ reload: "cold", documents: 999, folders: 999, medianRequests: 1 }]
        : []),
      {
        reload: "settled",
        documents: 10,
        folders: 2,
        medianRequests: values.reloadReqs,
      },
    ],
    realtime: [
      ...(values.extraSteadyRealtime
        ? [{ pass: "steady", size: 100, statements: 99 }]
        : []),
      { pass: "declaration", size: 50, statements: values.realtimeStmts },
    ],
    rotations: [
      {
        phase: "fresh-reader-hydration",
        rotations: 5,
        depth: 2,
        medianRequests: values.rotationReqs,
        medianPgBytesReturned: values.rotationPgBytes,
      },
    ],
    baselines: [
      {
        phase: "first-unlink-rotate",
        sizeMiB: 4,
        race: true,
        medianPgStatements: values.baselinePgStmts,
      },
    ],
  };
}

describe("epochDescriptors and epochPairPickers", () => {
  test("preserves exact metadata, headline flags, and pair pickers across all 44 metric specs", () => {
    expect(METRIC_SPECS.map((s) => s.key)).toEqual([
      "canaries.requests",
      "canaries.requestBytes",
      "canaries.responseBytes",
      "canaries.redundantBytes",
      "canaries.exactHeadRereads",
      "canaries.apiStatements",
      "canaries.apiTxStatements",
      "canaries.apiLockHoldStatements",
      "canaries.apiPureReadRepeats",
      "canaries.clientSqlStatements",
      "canaries.clientSqlTxControls",
      "canaries.clientSqlDurationMs",
      "canaries.clientSqlMaxHoldMs",
      "scenarios.requests",
      "scenarios.apiStatements",
      "scenarios.pureReadRepeats",
      "scenarios.clientSqlStatements",
      "hydration.coldPull.requests",
      "hydration.coldPull.serialRequests",
      "hydration.coldPull.totalMs",
      "hydration.coldPull.responseBytes",
      "hydration.coldPull.pgStatements",
      "hydration.coldPull.pgBytesReturned",
      "hydration.coldPull.localStatements",
      "reload.settled.requests",
      "reload.settled.responseBytes",
      "reload.settled.pgBytesReturned",
      "reload.settled.apiStatements",
      "reload.settled.clientStatements",
      "rotations.groupShrink.pgStatements",
      "rotations.freshReader.requests",
      "rotations.freshReader.pgBytesReturned",
      "realtime.declaration.statements",
      "realtime.declaration.bytesReturned",
      "baselines.firstUnlink.pgStatements",
      ...NO_PAIR_METRIC_KEYS,
    ]);
    expect(METRIC_SPECS.filter((s) => s.headline).map((s) => s.key)).toEqual([
      "canaries.requests",
      "canaries.apiStatements",
      "canaries.clientSqlStatements",
      "scenarios.apiStatements",
      "hydration.coldPull.requests",
      "hydration.coldPull.totalMs",
    ]);
    for (const spec of METRIC_SPECS) {
      if (!spec.headline) {
        expect(Object.hasOwn(spec, "headline")).toBe(false);
      }
    }
    expect(
      METRIC_SPECS.filter((s) => s.pickPair === undefined).map((s) => s.key),
    ).toEqual([...NO_PAIR_METRIC_KEYS]);
  });

  test("pair pickers handle max, aggregate match, scenario fallback, and probe row filters", () => {
    const before = makePairFixture({
      lockHold: 12,
      maxHoldA: 5,
      maxHoldB: 9,
      scenarioReqs: 40,
      reloadReqs: 7,
      extraColdReload: true,
      realtimeStmts: 11,
      extraSteadyRealtime: true,
      rotationReqs: 10,
      rotationPgBytes: 500,
      baselinePgStmts: 20,
    });
    const after = makePairFixture({
      lockHold: 8,
      maxHoldA: 4,
      maxHoldB: 6,
      reverseCanaries: true,
      scenarioReqs: 30,
      reloadReqs: 5,
      realtimeStmts: 9,
      rotationReqs: 11,
      rotationPgBytes: 420,
      baselinePgStmts: 15,
    });
    expect(sharedCanaryMaxPair(before, after, "clientSqlMaxHoldMs")).toEqual([
      9, 6,
    ]);
    expect(
      matchingCanaryAggregatePair(before, after, "apiLockHoldStatements"),
    ).toEqual([12, 8]);
    expect(sharedScenarioSumPair(before, after, "requests")).toEqual([40, 30]);
    expect(sharedSettledReloadPair(before, after, "medianRequests")).toEqual([
      7, 5,
    ]);
    expect(sharedRealtimePair(before, after, "statements")).toEqual([11, 9]);
    expect(
      sharedRotationPair(
        before,
        after,
        "fresh-reader-hydration",
        "medianPgBytesReturned",
        true,
      ),
    ).toBeUndefined();
    expect(
      sharedRotationPair(
        before,
        after,
        "fresh-reader-hydration",
        "medianPgBytesReturned",
        false,
      ),
    ).toEqual([500, 420]);
    expect(
      sharedBaselinePair(
        before,
        after,
        "first-unlink-rotate",
        "medianPgStatements",
      ),
    ).toEqual([20, 15]);
  });
});
