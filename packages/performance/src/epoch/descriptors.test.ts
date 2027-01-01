import { describe, expect, test } from "bun:test";
import { epochMetricDescriptors } from "./descriptors";
import {
  CURRENT_EPOCH,
  EPOCH_SCHEMA_VERSION,
  type EpochSnapshot,
} from "./schema";

function baseSnapshot(overrides: Partial<EpochSnapshot> = {}): EpochSnapshot {
  return {
    schemaVersion: EPOCH_SCHEMA_VERSION,
    epoch: CURRENT_EPOCH,
    id: "000-base",
    label: "Base",
    kind: "baseline",
    recordedAt: "2026-12-01T00:00:00.000Z",
    revision: "a".repeat(40),
    dirty: false,
    issues: [],
    runtime: { bun: "1.5.0", platform: "darwin", arch: "arm64", cpu: null },
    inventory: {
      postgres: {
        tables: 50,
        columns: 400,
        indexes: 120,
        migrations: 12,
        duplicateIndexes: 1,
        unreadTables: 0,
        unreadColumns: 0,
      },
      sqlite: {
        totalTables: 40,
        sdkTables: 35,
        appProjectionTables: 5,
        columns: 300,
        indexes: 60,
        duplicateIndexes: 0,
        unreadTables: 0,
        unreadColumns: 0,
      },
      openapi: {
        paths: 80,
        operations: 90,
        distinctResponseFields: 300,
        unreadResponseFieldLeads: 2,
        unreadFields: ["a", "b"],
      },
      canaries: {
        budgetAssertions: 15,
        driftedPhases: 3,
        maxHeadroom: 10,
        totalHeadroom: 20,
      },
    },
    canaries: {
      canaryCount: 2,
      wallMs: 5000,
      requests: 30,
      requestBytes: 1000,
      responseBytes: 2000,
      redundantBytes: 100,
      echoBytes: 40,
      redeliveredBytes: 40,
      reDownloadedUploadBytes: 20,
      exactHeadRereads: 3,
      manifestCitations: 50,
      wsHints: 4,
      apiStatements: 300,
      apiTxStatements: 200,
      apiLockHoldStatements: 100,
      apiSameKeyRepeats: 10,
      apiPureReadRepeats: 5,
      clientSqlStatements: 500,
      clientSqlInLock: 300,
      clientSqlDurationMs: 120,
      clientSqlMutations: 40,
      clientSqlTxControls: 80,
      clientSqlMaxHoldMs: 25,
      clientSqlMaxWaitMs: 12,
      topApiRoutes: [],
      topClientQueries: [],
      byCanary: [
        {
          canary: "Alpha",
          wallMs: 2000,
          requests: 10,
          requestBytes: 400,
          responseBytes: 800,
          redundantBytes: 40,
          exactHeadRereads: 1,
          apiStatements: 100,
          apiTxStatements: 60,
          apiPureReadRepeats: 2,
          clientSqlStatements: 200,
          clientSqlMaxHoldMs: 10,
        },
        {
          canary: "Beta",
          wallMs: 3000,
          requests: 20,
          requestBytes: 600,
          responseBytes: 1200,
          redundantBytes: 60,
          exactHeadRereads: 2,
          apiStatements: 200,
          apiTxStatements: 140,
          apiPureReadRepeats: 3,
          clientSqlStatements: 300,
          clientSqlMaxHoldMs: 25,
        },
      ],
    },
    plans: {
      inspected: 20,
      planned: 18,
      skipped: 2,
      seqScanQueries: 1,
      sortQueries: 2,
      materializeQueries: 3,
      flagged: [],
    },
    scenarios: {
      scenarioCount: 2,
      wallMs: 4000,
      requests: 40,
      conflicts: 1,
      requestBytes: 2000,
      responseBytes: 4000,
      apiStatements: 400,
      pureReadRepeats: 8,
      clientSqlStatements: 600,
      byScenario: [
        {
          scenario: "S1",
          wallMs: 1500,
          requests: 15,
          conflicts: 0,
          requestBytes: 700,
          responseBytes: 1500,
          apiStatements: 150,
          pureReadRepeats: 3,
          clientSqlStatements: 250,
        },
        {
          scenario: "S2",
          wallMs: 2500,
          requests: 25,
          conflicts: 1,
          requestBytes: 1300,
          responseBytes: 2500,
          apiStatements: 250,
          pureReadRepeats: 5,
          clientSqlStatements: 350,
        },
      ],
    },
    reload: [
      {
        documents: 100,
        folders: 10,
        reload: "settled",
        medianRequests: 2,
        medianSettledMs: 100,
        medianApiStatements: 50,
        medianClientStatements: 200,
        medianResponseBytes: 10_000,
        medianPgBytesReturned: 40_000,
      },
      {
        documents: 500,
        folders: 20,
        reload: "settled",
        medianRequests: 5,
        medianSettledMs: 300,
        medianApiStatements: 120,
        medianClientStatements: 500,
        medianResponseBytes: 25_000,
        medianPgBytesReturned: 90_000,
      },
    ],
    realtime: [
      {
        size: 100,
        pass: "declaration",
        medianDurationMs: 20,
        medianCpuMs: 10,
        statements: 9,
        roundTrips: 9,
        rows: 100,
        bytesReturned: 500_000,
      },
    ],
    rotations: [
      {
        phase: "group-shrink",
        rotations: 10,
        depth: 3,
        medianWallMs: 50,
        medianRequests: 4,
        maxConflicts: 0,
        medianPgStatements: 80,
        medianLocalSqlCalls: 120,
      },
      {
        phase: "fresh-reader-hydration",
        rotations: 10,
        depth: 3,
        medianWallMs: 120,
        medianRequests: 57,
        maxConflicts: 0,
        medianPgStatements: 300,
        medianLocalSqlCalls: 600,
        medianPgBytesReturned: 1_000_000,
      },
    ],
    baselines: [
      {
        phase: "first-unlink-rotate",
        sizeMiB: 10,
        race: false,
        baselineMode: "full",
        medianWallMs: 200,
        medianRequests: 12,
        maxConflicts: 0,
        medianPgStatements: 140,
        medianLocalSqlCalls: 220,
        peakRssDeltaMiB: 30,
      },
    ],
    hydration: [
      {
        folders: 54,
        documents: 0,
        fanout: 10,
        latencyMs: 300,
        medianRequests: 20,
        medianSerialRequests: 7,
        medianTotalMs: 4200,
        medianListMs: 1000,
        medianMetadataMs: 2000,
        medianResponseBytes: 500_000,
        medianPgStatements: 200,
        medianPgBytesReturned: 2_000_000,
        medianLocalStatements: 3000,
      },
    ],
    ...overrides,
  };
}

describe("epochMetricDescriptors characterization", () => {
  test("preserves canonical descriptor order, metadata, and single/pair pickers", () => {
    const metadata = epochMetricDescriptors.map((d) =>
      [
        d.key,
        d.dimension,
        d.label,
        d.unit,
        d.direction,
        d.noiseThresholdPct,
        d.pickPair ? "pair" : "single",
      ].join("|"),
    );
    expect(metadata).toEqual([
      "inventory.postgres.tables|Schema|API Postgres tables|tables|neutral|0|single",
      "inventory.postgres.indexes|Schema|API Postgres indexes|indexes|neutral|0|single",
      "inventory.postgres.duplicateIndexes|Schema|API duplicate indexes|indexes|lower-is-better|0|single",
      "inventory.sqlite.totalTables|Schema|Client SQLite tables|tables|neutral|0|single",
      "inventory.openapi.unreadLeads|Schema|Unread 2xx OpenAPI fields|fields|lower-is-better|0|single",
      "inventory.canaries.driftedPhases|Schema|Drifted canary ceilings|phases|lower-is-better|0|single",
      "canaries.requests|Wire|Canary requests|reqs|lower-is-better|0|pair",
      "canaries.requestBytes|Wire|Canary request bytes|B|lower-is-better|0.5|pair",
      "canaries.responseBytes|Wire|Canary response bytes|B|lower-is-better|0.5|pair",
      "canaries.redundantBytes|Wire|Canary redundant response bytes|B|lower-is-better|0.5|pair",
      "canaries.exactHeadRereads|Wire|Exact-head policy re-reads|reads|lower-is-better|0|pair",
      "canaries.apiStatements|API DB|Canary API SQL statements|stmts|lower-is-better|0.5|pair",
      "canaries.apiTxStatements|API DB|Canary API in-tx statements|stmts|lower-is-better|0.5|pair",
      "canaries.apiLockHoldStatements|API DB|Canary API lock-hold statements|stmts|lower-is-better|0.5|pair",
      "canaries.apiPureReadRepeats|API DB|Canary API pure read repeats|repeats|lower-is-better|1|pair",
      "canaries.clientSqlStatements|Client SQLite|Canary client SQLite statements|stmts|lower-is-better|1|pair",
      "canaries.clientSqlTxControls|Client SQLite|Canary SQLite tx controls|stmts|lower-is-better|1|pair",
      "canaries.clientSqlDurationMs|Client SQLite|Canary SQLite total duration|ms|lower-is-better|5|pair",
      "canaries.clientSqlMaxHoldMs|Client SQLite|Canary SQLite max lock hold|ms|lower-is-better|10|pair",
      "plans.seqScanQueries|Plans|Postgres generic Seq Scans|queries|lower-is-better|0|single",
      "plans.sortQueries|Plans|Postgres generic Sort plans|queries|lower-is-better|0|single",
      "plans.materializeQueries|Plans|Postgres generic Materialize plans|queries|lower-is-better|0|single",
      "scenarios.requests|Scenarios|Bob-and-Alice HTTP requests|reqs|lower-is-better|0.5|pair",
      "scenarios.apiStatements|Scenarios|Bob-and-Alice API statements|stmts|lower-is-better|0.5|pair",
      "scenarios.pureReadRepeats|Scenarios|Bob-and-Alice pure read repeats|repeats|lower-is-better|1|pair",
      "scenarios.clientSqlStatements|Scenarios|Bob-and-Alice client SQLite|stmts|lower-is-better|0.5|pair",
      "reload.settled.requests|Reload|Settled reload requests (shared max tier)|reqs|lower-is-better|0|pair",
      "reload.settled.responseBytes|Reload|Settled reload response bytes|B|lower-is-better|0.5|pair",
      "reload.settled.pgBytesReturned|Reload|Settled reload PG bytes returned|B|lower-is-better|0.1|pair",
      "reload.settled.apiStatements|Reload|Settled reload API statements|stmts|lower-is-better|0|pair",
      "reload.settled.clientStatements|Reload|Settled reload client SQLite|stmts|lower-is-better|0|pair",
      "realtime.declaration.statements|Realtime|Realtime hub auth statements|stmts|lower-is-better|0|pair",
      "realtime.declaration.bytesReturned|Realtime|Realtime hub auth PG bytes|B|lower-is-better|0.5|pair",
      "rotations.groupShrink.pgStatements|Rotations|Rotation group-shrink PG statements|stmts|lower-is-better|0.5|pair",
      "rotations.freshReader.requests|Rotations|Rotation fresh-reader requests|reqs|lower-is-better|2|pair",
      "rotations.freshReader.pgBytesReturned|Rotations|Rotation fresh-reader PG bytes returned|B|lower-is-better|0.1|pair",
      "baselines.firstUnlink.pgStatements|Baselines|Baseline first-unlink PG statements|stmts|lower-is-better|1.5|pair",
      "hydration.coldPull.requests|Hydration|Cold folder pull requests|reqs|lower-is-better|1|pair",
      "hydration.coldPull.serialRequests|Hydration|Cold folder pull serial requests|reqs|lower-is-better|2|pair",
      "hydration.coldPull.totalMs|Hydration|Cold folder pull wall time|ms|lower-is-better|10|pair",
      "hydration.coldPull.responseBytes|Hydration|Cold folder pull HTTP response bytes|B|lower-is-better|0.5|pair",
      "hydration.coldPull.pgStatements|Hydration|Cold folder pull PG statements|stmts|lower-is-better|0.5|pair",
      "hydration.coldPull.pgBytesReturned|Hydration|Cold folder pull PG bytes returned|B|lower-is-better|0.5|pair",
      "hydration.coldPull.localStatements|Hydration|Cold folder pull client SQLite|stmts|lower-is-better|0.5|pair",
    ]);

    const s = baseSnapshot();
    const picked = new Map(
      epochMetricDescriptors.map((d) => [d.key, d.pick(s)]),
    );
    expect(Object.fromEntries(picked)).toEqual({
      "inventory.postgres.tables": 50,
      "inventory.postgres.indexes": 120,
      "inventory.postgres.duplicateIndexes": 1,
      "inventory.sqlite.totalTables": 40,
      "inventory.openapi.unreadLeads": 2,
      "inventory.canaries.driftedPhases": 3,
      "canaries.requests": 30,
      "canaries.requestBytes": 1000,
      "canaries.responseBytes": 2000,
      "canaries.redundantBytes": 100,
      "canaries.exactHeadRereads": 3,
      "canaries.apiStatements": 300,
      "canaries.apiTxStatements": 200,
      "canaries.apiLockHoldStatements": 100,
      "canaries.apiPureReadRepeats": 5,
      "canaries.clientSqlStatements": 500,
      "canaries.clientSqlTxControls": 80,
      "canaries.clientSqlDurationMs": 120,
      "canaries.clientSqlMaxHoldMs": 25,
      "plans.seqScanQueries": 1,
      "plans.sortQueries": 2,
      "plans.materializeQueries": 3,
      "scenarios.requests": 40,
      "scenarios.apiStatements": 400,
      "scenarios.pureReadRepeats": 8,
      "scenarios.clientSqlStatements": 600,
      "reload.settled.requests": 5,
      "reload.settled.responseBytes": 25_000,
      "reload.settled.pgBytesReturned": 90_000,
      "reload.settled.apiStatements": 120,
      "reload.settled.clientStatements": 500,
      "realtime.declaration.statements": 9,
      "realtime.declaration.bytesReturned": 500_000,
      "rotations.groupShrink.pgStatements": 80,
      "rotations.freshReader.requests": 57,
      "rotations.freshReader.pgBytesReturned": 1_000_000,
      "baselines.firstUnlink.pgStatements": 140,
      "hydration.coldPull.requests": 20,
      "hydration.coldPull.serialRequests": 7,
      "hydration.coldPull.totalMs": 4200,
      "hydration.coldPull.responseBytes": 500_000,
      "hydration.coldPull.pgStatements": 200,
      "hydration.coldPull.pgBytesReturned": 2_000_000,
      "hydration.coldPull.localStatements": 3000,
    });

    for (const d of epochMetricDescriptors) {
      if (!d.pickPair) continue;
      const value = picked.get(d.key);
      expect(typeof value).toBe("number");
      if (typeof value === "number") {
        expect(d.pickPair(s, s)).toEqual([value, value]);
      }
    }
  });

  test("skips freshReader PG bytes when request count differs by exactly 1 and compares otherwise", () => {
    const desc = epochMetricDescriptors.find(
      (d) => d.key === "rotations.freshReader.pgBytesReturned",
    );
    expect(desc).toBeDefined();
    const before = baseSnapshot();
    const beforeRotations = before.rotations ?? [];
    const oneOff = baseSnapshot({
      rotations: beforeRotations.map((r) =>
        r.phase === "fresh-reader-hydration"
          ? { ...r, medianRequests: 58, medianPgBytesReturned: 1_045_000 }
          : r,
      ),
    });
    const twoOff = baseSnapshot({
      rotations: beforeRotations.map((r) =>
        r.phase === "fresh-reader-hydration"
          ? { ...r, medianRequests: 59, medianPgBytesReturned: 1_100_000 }
          : r,
      ),
    });
    expect(desc?.pickPair?.(before, oneOff)).toBeUndefined();
    expect(desc?.pickPair?.(before, twoOff)).toEqual([1_000_000, 1_100_000]);
  });

  test("aligns partial canary subsets on sum/max and skips aggregate-only when subsets differ", () => {
    const before = baseSnapshot();
    const beforeCanaries = before.canaries;
    expect(beforeCanaries).toBeDefined();
    if (!beforeCanaries) return;
    const onlyAlpha = baseSnapshot({
      canaries: {
        ...beforeCanaries,
        canaryCount: 1,
        byCanary: beforeCanaries.byCanary.slice(0, 1),
      },
    });
    const sumDesc = epochMetricDescriptors.find(
      (d) => d.key === "canaries.requests",
    );
    const maxDesc = epochMetricDescriptors.find(
      (d) => d.key === "canaries.clientSqlMaxHoldMs",
    );
    const aggDesc = epochMetricDescriptors.find(
      (d) => d.key === "canaries.apiLockHoldStatements",
    );
    expect(sumDesc?.pickPair?.(before, onlyAlpha)).toEqual([10, 10]);
    expect(maxDesc?.pickPair?.(before, onlyAlpha)).toEqual([10, 10]);
    expect(aggDesc?.pickPair?.(before, onlyAlpha)).toBeUndefined();
  });
});
