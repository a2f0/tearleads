import { describe, expect, test } from "bun:test";
import { METRIC_SPECS } from "./epochDescriptors";
import { sharedRotationPair } from "./epochPairPickers";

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
      clientSqlMaxHoldMs: Math.max(values.maxHoldA, values.maxHoldB),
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
    inventory: { openapi: { unreadResponseFieldLeads: 3 } },
  };
}

function requireSpec(key: string) {
  const spec = METRIC_SPECS.find((entry) => entry.key === key);
  if (!spec) throw new Error(`Missing metric spec ${key}`);
  return spec;
}

describe("epochDescriptors and epochPairPickers", () => {
  test("preserves exact key order, dimensions, units, headline flags, and pickPair presence", () => {
    expect(METRIC_SPECS.map((s) => [s.key, s.dimension, s.unit])).toEqual([
      ["canaries.requests", "Wire", "reqs"],
      ["canaries.requestBytes", "Wire", "B"],
      ["canaries.responseBytes", "Wire", "B"],
      ["canaries.redundantBytes", "Wire", "B"],
      ["canaries.exactHeadRereads", "Wire", "reads"],
      ["canaries.apiStatements", "API DB", "stmts"],
      ["canaries.apiTxStatements", "API DB", "stmts"],
      ["canaries.apiLockHoldStatements", "API DB", "stmts"],
      ["canaries.apiPureReadRepeats", "API DB", "repeats"],
      ["canaries.clientSqlStatements", "Client SQLite", "stmts"],
      ["canaries.clientSqlTxControls", "Client SQLite", "stmts"],
      ["canaries.clientSqlDurationMs", "Client SQLite", "ms"],
      ["canaries.clientSqlMaxHoldMs", "Client SQLite", "ms"],
      ["scenarios.requests", "Scenarios", "reqs"],
      ["scenarios.apiStatements", "Scenarios", "stmts"],
      ["scenarios.pureReadRepeats", "Scenarios", "repeats"],
      ["scenarios.clientSqlStatements", "Scenarios", "stmts"],
      ["hydration.coldPull.requests", "Hydration", "reqs"],
      ["hydration.coldPull.serialRequests", "Hydration", "reqs"],
      ["hydration.coldPull.totalMs", "Hydration", "ms"],
      ["hydration.coldPull.responseBytes", "Hydration", "B"],
      ["hydration.coldPull.pgStatements", "Hydration", "stmts"],
      ["hydration.coldPull.pgBytesReturned", "Hydration", "B"],
      ["hydration.coldPull.localStatements", "Hydration", "stmts"],
      ["reload.settled.requests", "Reload", "reqs"],
      ["reload.settled.responseBytes", "Reload", "B"],
      ["reload.settled.pgBytesReturned", "Reload", "B"],
      ["reload.settled.apiStatements", "Reload", "stmts"],
      ["reload.settled.clientStatements", "Reload", "stmts"],
      ["rotations.groupShrink.pgStatements", "Rotations", "stmts"],
      ["rotations.freshReader.requests", "Rotations", "reqs"],
      ["rotations.freshReader.pgBytesReturned", "Rotations", "B"],
      ["realtime.declaration.statements", "Realtime", "stmts"],
      ["realtime.declaration.bytesReturned", "Realtime", "B"],
      ["baselines.firstUnlink.pgStatements", "Baselines", "stmts"],
      ["plans.seqScanQueries", "Plans", "queries"],
      ["plans.sortQueries", "Plans", "queries"],
      ["plans.materializeQueries", "Plans", "queries"],
      ["inventory.postgres.tables", "Schema", "tables"],
      ["inventory.postgres.indexes", "Schema", "indexes"],
      ["inventory.postgres.duplicateIndexes", "Schema", "indexes"],
      ["inventory.sqlite.totalTables", "Schema", "tables"],
      ["inventory.openapi.unreadLeads", "Schema", "fields"],
      ["inventory.canaries.driftedPhases", "Schema", "phases"],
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
      expect(spec.label.length).toBeGreaterThan(0);
      expect(spec.shortLabel.length).toBeGreaterThan(0);
      expect(spec.label).not.toBe(spec.unit);
      if (!spec.headline) {
        expect(Object.hasOwn(spec, "headline")).toBe(false);
      }
    }
    expect(
      METRIC_SPECS.filter((s) => s.pickPair === undefined).map((s) => s.key),
    ).toEqual([...NO_PAIR_METRIC_KEYS]);
  });

  test("METRIC_SPECS pick and pickPair wire max, aggregate match, path overrides, and probe filters", () => {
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
    expect(requireSpec("inventory.openapi.unreadLeads").pick(before)).toBe(3);
    expect(
      requireSpec("canaries.clientSqlMaxHoldMs").pickPair?.(before, after),
    ).toEqual([9, 6]);
    expect(
      requireSpec("canaries.apiLockHoldStatements").pickPair?.(before, after),
    ).toEqual([12, 8]);
    expect(requireSpec("scenarios.requests").pickPair?.(before, after)).toEqual(
      [40, 30],
    );
    expect(
      requireSpec("reload.settled.requests").pickPair?.(before, after),
    ).toEqual([7, 5]);
    expect(
      requireSpec("realtime.declaration.statements").pickPair?.(before, after),
    ).toEqual([11, 9]);
    // skipOneRequestDiff=true suppresses a 1-request step on fresh-reader PG bytes.
    expect(
      requireSpec("rotations.freshReader.pgBytesReturned").pickPair?.(
        before,
        after,
      ),
    ).toBeUndefined();
    expect(
      requireSpec("rotations.freshReader.requests").pickPair?.(before, after),
    ).toEqual([10, 11]);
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
      requireSpec("baselines.firstUnlink.pgStatements").pickPair?.(
        before,
        after,
      ),
    ).toEqual([20, 15]);
  });
});
