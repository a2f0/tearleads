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

interface PairFixtureInput {
  lockHold: number;
  txControls: number;
  durationMs: number;
  maxHoldA: number;
  maxHoldB: number;
  extraCanaryMaxHold?: number;
  reverseCanaries?: boolean;
  scenarioReqs: number;
  reloadReqs: number;
  realtimeStmts: number;
  rotationReqs: number;
  rotationPgBytes: number;
  baselinePgStmts: number;
}

function makePairFixture(values: PairFixtureInput) {
  const byCanary = [
    {
      canary: "a",
      clientSqlMaxHoldMs: values.maxHoldA,
      clientSqlTxControls: 1,
      clientSqlDurationMs: 2,
    },
    {
      canary: "b",
      clientSqlMaxHoldMs: values.maxHoldB,
      clientSqlTxControls: 1,
      clientSqlDurationMs: 2,
    },
    ...(values.extraCanaryMaxHold !== undefined
      ? [{ canary: "c", clientSqlMaxHoldMs: values.extraCanaryMaxHold }]
      : []),
  ];
  return {
    canaries: {
      canaryCount: byCanary.length,
      apiLockHoldStatements: values.lockHold,
      clientSqlTxControls: values.txControls,
      clientSqlDurationMs: values.durationMs,
      // Intentionally differs from per-canary max so max vs aggregate is distinct.
      clientSqlMaxHoldMs: 999,
      byCanary: values.reverseCanaries ? [...byCanary].reverse() : byCanary,
    },
    scenarios: { scenarioCount: 2, requests: values.scenarioReqs },
    // Larger decoy rows in both before and after must be excluded by predicates.
    reload: [
      { reload: "cold", documents: 999, folders: 999, medianRequests: 1 },
      {
        reload: "settled",
        documents: 10,
        folders: 2,
        medianRequests: values.reloadReqs,
      },
    ],
    realtime: [
      { pass: "steady", size: 100, statements: 99 },
      { pass: "declaration", size: 50, statements: values.realtimeStmts },
    ],
    rotations: [
      {
        phase: "other-phase",
        rotations: 99,
        depth: 99,
        medianRequests: 999,
        medianPgBytesReturned: 9999,
      },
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
        phase: "other-baseline",
        sizeMiB: 99,
        race: true,
        medianPgStatements: 999,
      },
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
  test("preserves exact key order, dimensions, labels, units, headline flags, and pickPair presence", () => {
    expect(
      METRIC_SPECS.map(
        (s) => `${s.key}|${s.dimension}|${s.unit}|${s.label}|${s.shortLabel}`,
      ),
    ).toEqual([
      "canaries.requests|Wire|reqs|Canary requests|Canary reqs",
      "canaries.requestBytes|Wire|B|Canary request bytes|Canary req bytes",
      "canaries.responseBytes|Wire|B|Canary response bytes|Canary resp bytes",
      "canaries.redundantBytes|Wire|B|Canary redundant response bytes|Redundant bytes",
      "canaries.exactHeadRereads|Wire|reads|Exact-head policy re-reads|Policy re-reads",
      "canaries.apiStatements|API DB|stmts|Canary API SQL statements|Canary API SQL",
      "canaries.apiTxStatements|API DB|stmts|Canary API in-tx statements|API in-tx SQL",
      "canaries.apiLockHoldStatements|API DB|stmts|Canary API lock-hold statements|API lock-hold SQL",
      "canaries.apiPureReadRepeats|API DB|repeats|Canary API pure read repeats|API read repeats",
      "canaries.clientSqlStatements|Client SQLite|stmts|Canary client SQLite statements|Client SQLite",
      "canaries.clientSqlTxControls|Client SQLite|stmts|Canary SQLite tx controls|SQLite tx controls",
      "canaries.clientSqlDurationMs|Client SQLite|ms|Canary SQLite total duration|SQLite duration",
      "canaries.clientSqlMaxHoldMs|Client SQLite|ms|Canary SQLite max lock hold|SQLite max hold",
      "scenarios.requests|Scenarios|reqs|Bob-and-Alice HTTP requests|Scenario reqs",
      "scenarios.apiStatements|Scenarios|stmts|Bob-and-Alice API statements|Scenario API SQL",
      "scenarios.pureReadRepeats|Scenarios|repeats|Bob-and-Alice pure read repeats|Scenario repeats",
      "scenarios.clientSqlStatements|Scenarios|stmts|Bob-and-Alice client SQLite|Scenario SQLite",
      "hydration.coldPull.requests|Hydration|reqs|Cold folder pull requests|Hydration reqs",
      "hydration.coldPull.serialRequests|Hydration|reqs|Cold folder pull serial requests|Hydration serial",
      "hydration.coldPull.totalMs|Hydration|ms|Cold folder pull wall time|Hydration wall ms",
      "hydration.coldPull.responseBytes|Hydration|B|Cold folder pull HTTP response bytes|Hydration HTTP B",
      "hydration.coldPull.pgStatements|Hydration|stmts|Cold folder pull PG statements|Hydration PG SQL",
      "hydration.coldPull.pgBytesReturned|Hydration|B|Cold folder pull PG bytes returned|Hydration PG B",
      "hydration.coldPull.localStatements|Hydration|stmts|Cold folder pull client SQLite|Hydration SQLite",
      "reload.settled.requests|Reload|reqs|Settled reload requests|Reload reqs",
      "reload.settled.responseBytes|Reload|B|Settled reload response bytes|Reload HTTP B",
      "reload.settled.pgBytesReturned|Reload|B|Settled reload PG bytes returned|Reload PG B",
      "reload.settled.apiStatements|Reload|stmts|Settled reload API statements|Reload API SQL",
      "reload.settled.clientStatements|Reload|stmts|Settled reload client SQLite|Reload SQLite",
      "rotations.groupShrink.pgStatements|Rotations|stmts|Rotation group-shrink PG statements|Shrink PG SQL",
      "rotations.freshReader.requests|Rotations|reqs|Rotation fresh-reader requests|Fresh-reader reqs",
      "rotations.freshReader.pgBytesReturned|Rotations|B|Rotation fresh-reader PG bytes returned|Fresh-reader PG B",
      "realtime.declaration.statements|Realtime|stmts|Realtime hub auth statements|Hub auth SQL",
      "realtime.declaration.bytesReturned|Realtime|B|Realtime hub auth PG bytes|Hub auth PG B",
      "baselines.firstUnlink.pgStatements|Baselines|stmts|Baseline first-unlink PG statements|Unlink PG SQL",
      "plans.seqScanQueries|Plans|queries|Postgres generic Seq Scans|PG Seq Scans",
      "plans.sortQueries|Plans|queries|Postgres generic Sort plans|PG Sort plans",
      "plans.materializeQueries|Plans|queries|Postgres generic Materialize plans|PG Materialize",
      "inventory.postgres.tables|Schema|tables|API Postgres tables|PG tables",
      "inventory.postgres.indexes|Schema|indexes|API Postgres indexes|PG indexes",
      "inventory.postgres.duplicateIndexes|Schema|indexes|API duplicate indexes|Dup indexes",
      "inventory.sqlite.totalTables|Schema|tables|Client SQLite tables|SQLite tables",
      "inventory.openapi.unreadLeads|Schema|fields|Unread 2xx OpenAPI fields|Unread OpenAPI",
      "inventory.canaries.driftedPhases|Schema|phases|Drifted canary ceilings|Drifted ceilings",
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

  test("METRIC_SPECS pick and pickPair wire max, aggregate match, path overrides, and probe filters", () => {
    const before = makePairFixture({
      lockHold: 12,
      txControls: 20,
      durationMs: 300,
      maxHoldA: 5,
      maxHoldB: 9,
      scenarioReqs: 40,
      reloadReqs: 7,
      realtimeStmts: 11,
      rotationReqs: 10,
      rotationPgBytes: 500,
      baselinePgStmts: 20,
    });
    const afterBase: PairFixtureInput = {
      lockHold: 8,
      txControls: 14,
      durationMs: 220,
      maxHoldA: 4,
      maxHoldB: 6,
      scenarioReqs: 30,
      reloadReqs: 5,
      realtimeStmts: 9,
      rotationReqs: 11,
      rotationPgBytes: 420,
      baselinePgStmts: 15,
    };
    const after = makePairFixture({ ...afterBase, reverseCanaries: true });
    const afterWithExtraCanary = makePairFixture({
      ...afterBase,
      extraCanaryMaxHold: 50,
    });
    expect(requireSpec("inventory.openapi.unreadLeads").pick(before)).toBe(3);
    // Max pair uses shared per-canary max (not sum and not section total 999),
    // and still compares shared canaries when an extra canary is added.
    expect(
      requireSpec("canaries.clientSqlMaxHoldMs").pickPair?.(
        before,
        afterWithExtraCanary,
      ),
    ).toEqual([9, 6]);
    // Matching aggregate pairs read section totals on matching canary sets
    // (distinct from per-canary sum 2) and return undefined when sets diverge.
    for (const [key, expected] of [
      ["canaries.apiLockHoldStatements", [12, 8]],
      ["canaries.clientSqlTxControls", [20, 14]],
      ["canaries.clientSqlDurationMs", [300, 220]],
    ] as const) {
      expect(requireSpec(key).pickPair?.(before, after)).toEqual(expected);
      expect(
        requireSpec(key).pickPair?.(before, afterWithExtraCanary),
      ).toBeUndefined();
    }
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
