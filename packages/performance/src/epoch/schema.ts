/**
 * Committed structured performance ledger schema (Epoch 2+).
 *
 * Raw JSON/JSONL captures stay private under `.test_files/performance/`.
 * Epoch snapshots store only normalized, secret-free numeric and structural
 * metrics under `packages/performance/results/epoch-<n>/` so longitudinal
 * improvements, regressions, and cross-dimension tradeoffs can be analyzed
 * across revisions, pull requests, and optimization passes.
 */

export const EPOCH_SCHEMA_VERSION = 1 as const;
export const CURRENT_EPOCH = 2 as const;

export type EpochEntryKind = "baseline" | "checkpoint" | "final";

export interface EpochRuntimeInfo {
  readonly bun: string;
  readonly platform: string;
  readonly arch: string;
  readonly cpu: string | null;
}

interface EpochEntryIdentity {
  readonly id: string;
  readonly label: string;
  readonly kind: EpochEntryKind;
  readonly recordedAt: string;
  readonly revision: string;
  readonly dirty: boolean;
  readonly pr?: number;
  readonly issues: readonly number[];
  readonly notes?: string;
  readonly agent?: string;
  readonly effort?: string;
}

export interface EpochManifestEntry extends EpochEntryIdentity {
  readonly seq: number;
  readonly snapshotFile: string;
}

type ReadonlyFields<K extends string, T> = { readonly [P in K]: T };

export interface EpochManifest {
  readonly schemaVersion: typeof EPOCH_SCHEMA_VERSION;
  readonly epoch: number;
  readonly title: string;
  readonly startedAt: string;
  readonly description: string;
  readonly entries: readonly EpochManifestEntry[];
}

type EpochDbInventoryCounts = ReadonlyFields<
  "columns" | "indexes" | "duplicateIndexes" | "unreadTables" | "unreadColumns",
  number
>;

export interface EpochInventoryMetrics {
  readonly postgres: EpochDbInventoryCounts & {
    readonly tables: number;
    readonly migrations: number;
  };
  readonly sqlite: EpochDbInventoryCounts & {
    readonly totalTables: number;
    readonly sdkTables: number;
    readonly appProjectionTables: number;
  };
  readonly openapi: {
    readonly paths: number;
    readonly operations: number;
    readonly distinctResponseFields: number;
    readonly unreadResponseFieldLeads: number;
    readonly unreadFields: readonly string[];
  };
  readonly canaries: {
    readonly budgetAssertions: number;
    readonly driftedPhases: number;
    readonly maxHeadroom: number;
    readonly totalHeadroom: number;
  };
}

export interface EpochApiRouteMetrics {
  readonly route: string;
  readonly requests: number;
  readonly statements: number;
  readonly txStatements: number;
  readonly lockHoldStatements: number;
  readonly pureReadRepeats: number | null;
}

export interface EpochClientQueryMetrics {
  readonly sql: string;
  readonly count: number;
  readonly durationMs: number;
}

type EpochCanarySharedMetrics = {
  readonly wallMs: number;
} & ReadonlyFields<
  | "requests"
  | "requestBytes"
  | "responseBytes"
  | "redundantBytes"
  | "exactHeadRereads"
  | "apiStatements"
  | "apiTxStatements"
  | "apiPureReadRepeats"
  | "clientSqlStatements"
  | "clientSqlMaxHoldMs",
  number | null
>;

export type EpochCanaryEntry = EpochCanarySharedMetrics & {
  readonly canary: string;
};

export type EpochCanaryAggregateFields = {
  readonly wsHints: number;
} & ReadonlyFields<
  | "echoBytes"
  | "redeliveredBytes"
  | "reDownloadedUploadBytes"
  | "manifestCitations"
  | "apiLockHoldStatements"
  | "apiSameKeyRepeats"
  | "clientSqlInLock"
  | "clientSqlDurationMs"
  | "clientSqlMutations"
  | "clientSqlTxControls"
  | "clientSqlMaxWaitMs",
  number | null
>;

export type EpochCanariesMetrics = EpochCanarySharedMetrics &
  EpochCanaryAggregateFields & {
    readonly canaryCount: number;
    readonly topApiRoutes: readonly EpochApiRouteMetrics[];
    readonly topClientQueries: readonly EpochClientQueryMetrics[];
    readonly byCanary: readonly EpochCanaryEntry[];
  };

type EpochScenarioMetricTotals = ReadonlyFields<
  "wallMs" | "requests" | "conflicts" | "requestBytes" | "responseBytes",
  number
> &
  ReadonlyFields<
    "apiStatements" | "pureReadRepeats" | "clientSqlStatements",
    number | null
  >;

export type EpochScenarioEntry = EpochScenarioMetricTotals & {
  readonly scenario: string;
};

export type EpochScenariosMetrics = EpochScenarioMetricTotals & {
  readonly scenarioCount: number;
  readonly byScenario: readonly EpochScenarioEntry[];
};

export type EpochPlansMetrics = ReadonlyFields<
  | "inspected"
  | "planned"
  | "skipped"
  | "seqScanQueries"
  | "sortQueries"
  | "materializeQueries",
  number
> & {
  readonly flagged: readonly {
    readonly count: number;
    readonly warnings: readonly string[];
    readonly sqlPrefix: string;
  }[];
};

export interface EpochReloadRow {
  readonly documents: number;
  readonly folders: number;
  readonly reload: string;
  readonly medianRequests: number;
  readonly medianSettledMs: number;
  readonly medianApiStatements: number;
  readonly medianClientStatements: number;
  /**
   * Response body bytes of the reload's requests. Absent from snapshots
   * recorded before `perf:reload` counted bytes on the wire.
   */
  readonly medianResponseBytes?: number;
  /**
   * Bytes PostgreSQL returned to the API during the reload. A read that
   * selects a wider row moves this and no statement count.
   */
  readonly medianPgBytesReturned?: number;
}

export interface EpochRealtimeRow {
  readonly size: number;
  readonly pass: "declaration" | "revalidation";
  readonly medianDurationMs: number;
  readonly medianCpuMs: number;
  readonly statements: number;
  readonly roundTrips: number;
  readonly rows: number;
  readonly bytesReturned: number;
}

type EpochProbeTimingMetrics = {
  readonly phase: string;
} & ReadonlyFields<
  | "medianWallMs"
  | "medianRequests"
  | "maxConflicts"
  | "medianPgStatements"
  | "medianLocalSqlCalls",
  number
>;

export type EpochRotationRow = EpochProbeTimingMetrics & {
  readonly rotations: number;
  readonly depth: number;
  /** Bytes PostgreSQL returned to the API during the phase. */
  readonly medianPgBytesReturned?: number;
};

export type EpochBaselineRow = EpochProbeTimingMetrics & {
  readonly sizeMiB: number;
  readonly race: boolean;
  readonly baselineMode: string | null;
  readonly peakRssDeltaMiB: number;
};

export type EpochHydrationRow = ReadonlyFields<
  | "folders"
  | "documents"
  | "fanout"
  | "latencyMs"
  | "medianRequests"
  | "medianSerialRequests"
  | "medianTotalMs"
  | "medianListMs"
  | "medianMetadataMs"
  | "medianResponseBytes"
  | "medianPgStatements"
  | "medianPgBytesReturned"
  | "medianLocalStatements",
  number
>;

export interface EpochSnapshot extends EpochEntryIdentity {
  readonly schemaVersion: typeof EPOCH_SCHEMA_VERSION;
  readonly epoch: number;
  readonly runtime: EpochRuntimeInfo;
  readonly inventory?: EpochInventoryMetrics;
  readonly canaries?: EpochCanariesMetrics;
  readonly scenarios?: EpochScenariosMetrics;
  readonly plans?: EpochPlansMetrics;
  readonly reload?: readonly EpochReloadRow[];
  readonly realtime?: readonly EpochRealtimeRow[];
  readonly rotations?: readonly EpochRotationRow[];
  readonly baselines?: readonly EpochBaselineRow[];
  readonly hydration?: readonly EpochHydrationRow[];
}
