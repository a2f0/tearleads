import {
  matchingCanaryAggregatePair,
  sharedCanaryMaxPair,
  sharedCanarySumPair,
  sharedScenarioSumPair,
} from "./descriptorPickers";
import {
  buildMetricDescriptor,
  type MetricDescriptor,
  type MetricDescriptorMeta,
  type MetricDimension,
} from "./metricDescriptor";
import { probeMetricDescriptors } from "./probeDescriptors";
import type {
  EpochCanariesMetrics,
  EpochCanaryEntry,
  EpochScenarioEntry,
  EpochScenariosMetrics,
} from "./schema";

type SharedCanaryField = Exclude<
  keyof EpochCanaryEntry & keyof EpochCanariesMetrics,
  "canary"
>;
type SharedScenarioField = Exclude<
  keyof EpochScenarioEntry & keyof EpochScenariosMetrics,
  "scenario"
>;

function canarySumMetric(
  meta: MetricDescriptorMeta,
  field: SharedCanaryField,
): MetricDescriptor {
  return buildMetricDescriptor(
    meta,
    (s) => s.canaries?.[field],
    (b, a) =>
      sharedCanarySumPair(
        b,
        a,
        (c) => c[field],
        (e) => e[field],
      ),
  );
}

function canaryAggregateMetric(
  meta: MetricDescriptorMeta,
  pickTotal: (c: EpochCanariesMetrics) => number | null,
): MetricDescriptor {
  return buildMetricDescriptor(
    meta,
    (s) => (s.canaries ? pickTotal(s.canaries) : undefined),
    (b, a) => matchingCanaryAggregatePair(b, a, pickTotal),
  );
}

function scenarioSumMetric(
  meta: MetricDescriptorMeta,
  field: SharedScenarioField,
): MetricDescriptor {
  return buildMetricDescriptor(
    meta,
    (s) => s.scenarios?.[field],
    (b, a) =>
      sharedScenarioSumPair(
        b,
        a,
        (s) => s[field],
        (e) => e[field],
      ),
  );
}

function snapshotMetric(
  dimension: MetricDimension,
  meta: Omit<MetricDescriptorMeta, "dimension">,
  pick: MetricDescriptor["pick"],
): MetricDescriptor {
  return buildMetricDescriptor({ ...meta, dimension }, pick);
}

/**
 * Canonical cross-dimension scorecard tracked across every epoch snapshot.
 *
 * Keep explicit `key`, `direction`, and `noiseThresholdPct` literal properties
 * on each entry: `packages/metrics/src/epochs/epochs.test.ts` parses them from
 * source to verify lockstep parity without cross-package TypeScript imports.
 */
export const epochMetricDescriptors: readonly MetricDescriptor[] = [
  snapshotMetric(
    "Schema",
    {
      key: "inventory.postgres.tables",
      label: "API Postgres tables",
      unit: "tables",
      direction: "neutral",
      noiseThresholdPct: 0,
    },
    (s) => s.inventory?.postgres.tables,
  ),
  snapshotMetric(
    "Schema",
    {
      key: "inventory.postgres.indexes",
      label: "API Postgres indexes",
      unit: "indexes",
      direction: "neutral",
      noiseThresholdPct: 0,
    },
    (s) => s.inventory?.postgres.indexes,
  ),
  snapshotMetric(
    "Schema",
    {
      key: "inventory.postgres.duplicateIndexes",
      label: "API duplicate indexes",
      unit: "indexes",
      direction: "lower-is-better",
      noiseThresholdPct: 0,
    },
    (s) => s.inventory?.postgres.duplicateIndexes,
  ),
  snapshotMetric(
    "Schema",
    {
      key: "inventory.sqlite.totalTables",
      label: "Client SQLite tables",
      unit: "tables",
      direction: "neutral",
      noiseThresholdPct: 0,
    },
    (s) => s.inventory?.sqlite.totalTables,
  ),
  snapshotMetric(
    "Schema",
    {
      key: "inventory.openapi.unreadLeads",
      label: "Unread 2xx OpenAPI fields",
      unit: "fields",
      direction: "lower-is-better",
      noiseThresholdPct: 0,
    },
    (s) => s.inventory?.openapi.unreadResponseFieldLeads,
  ),
  snapshotMetric(
    "Schema",
    {
      key: "inventory.canaries.driftedPhases",
      label: "Drifted canary ceilings",
      unit: "phases",
      direction: "lower-is-better",
      noiseThresholdPct: 0,
    },
    (s) => s.inventory?.canaries.driftedPhases,
  ),
  canarySumMetric(
    {
      key: "canaries.requests",
      dimension: "Wire",
      label: "Canary requests",
      unit: "reqs",
      direction: "lower-is-better",
      noiseThresholdPct: 0,
    },
    "requests",
  ),
  canarySumMetric(
    {
      key: "canaries.requestBytes",
      dimension: "Wire",
      label: "Canary request bytes",
      unit: "B",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    "requestBytes",
  ),
  canarySumMetric(
    {
      key: "canaries.responseBytes",
      dimension: "Wire",
      label: "Canary response bytes",
      unit: "B",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    "responseBytes",
  ),
  canarySumMetric(
    {
      key: "canaries.redundantBytes",
      dimension: "Wire",
      label: "Canary redundant response bytes",
      unit: "B",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    "redundantBytes",
  ),
  canarySumMetric(
    {
      key: "canaries.exactHeadRereads",
      dimension: "Wire",
      label: "Exact-head policy re-reads",
      unit: "reads",
      direction: "lower-is-better",
      noiseThresholdPct: 0,
    },
    "exactHeadRereads",
  ),
  canarySumMetric(
    {
      key: "canaries.apiStatements",
      dimension: "API DB",
      label: "Canary API SQL statements",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    "apiStatements",
  ),
  canarySumMetric(
    {
      key: "canaries.apiTxStatements",
      dimension: "API DB",
      label: "Canary API in-tx statements",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    "apiTxStatements",
  ),
  canaryAggregateMetric(
    {
      key: "canaries.apiLockHoldStatements",
      dimension: "API DB",
      label: "Canary API lock-hold statements",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    (c) => c.apiLockHoldStatements,
  ),
  canarySumMetric(
    {
      key: "canaries.apiPureReadRepeats",
      dimension: "API DB",
      label: "Canary API pure read repeats",
      unit: "repeats",
      direction: "lower-is-better",
      noiseThresholdPct: 1,
    },
    "apiPureReadRepeats",
  ),
  canarySumMetric(
    {
      key: "canaries.clientSqlStatements",
      dimension: "Client SQLite",
      label: "Canary client SQLite statements",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 1,
    },
    "clientSqlStatements",
  ),
  canaryAggregateMetric(
    {
      key: "canaries.clientSqlTxControls",
      dimension: "Client SQLite",
      label: "Canary SQLite tx controls",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 1,
    },
    (c) => c.clientSqlTxControls,
  ),
  canaryAggregateMetric(
    {
      key: "canaries.clientSqlDurationMs",
      dimension: "Client SQLite",
      label: "Canary SQLite total duration",
      unit: "ms",
      direction: "lower-is-better",
      noiseThresholdPct: 5,
    },
    (c) => c.clientSqlDurationMs,
  ),
  buildMetricDescriptor(
    {
      key: "canaries.clientSqlMaxHoldMs",
      dimension: "Client SQLite",
      label: "Canary SQLite max lock hold",
      unit: "ms",
      direction: "lower-is-better",
      noiseThresholdPct: 10,
    },
    (s) => s.canaries?.clientSqlMaxHoldMs,
    (b, a) =>
      sharedCanaryMaxPair(
        b,
        a,
        (c) => c.clientSqlMaxHoldMs,
        (e) => e.clientSqlMaxHoldMs,
      ),
  ),
  buildMetricDescriptor(
    {
      key: "plans.seqScanQueries",
      dimension: "Plans",
      label: "Postgres generic Seq Scans",
      unit: "queries",
      direction: "lower-is-better",
      noiseThresholdPct: 0,
    },
    (s) => s.plans?.seqScanQueries,
  ),
  buildMetricDescriptor(
    {
      key: "plans.sortQueries",
      dimension: "Plans",
      label: "Postgres generic Sort plans",
      unit: "queries",
      direction: "lower-is-better",
      noiseThresholdPct: 0,
    },
    (s) => s.plans?.sortQueries,
  ),
  buildMetricDescriptor(
    {
      key: "plans.materializeQueries",
      dimension: "Plans",
      label: "Postgres generic Materialize plans",
      unit: "queries",
      direction: "lower-is-better",
      noiseThresholdPct: 0,
    },
    (s) => s.plans?.materializeQueries,
  ),
  scenarioSumMetric(
    {
      key: "scenarios.requests",
      dimension: "Scenarios",
      label: "Bob-and-Alice HTTP requests",
      unit: "reqs",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    "requests",
  ),
  scenarioSumMetric(
    {
      key: "scenarios.apiStatements",
      dimension: "Scenarios",
      label: "Bob-and-Alice API statements",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    "apiStatements",
  ),
  scenarioSumMetric(
    {
      key: "scenarios.pureReadRepeats",
      dimension: "Scenarios",
      label: "Bob-and-Alice pure read repeats",
      unit: "repeats",
      direction: "lower-is-better",
      noiseThresholdPct: 1,
    },
    "pureReadRepeats",
  ),
  scenarioSumMetric(
    {
      key: "scenarios.clientSqlStatements",
      dimension: "Scenarios",
      label: "Bob-and-Alice client SQLite",
      unit: "stmts",
      direction: "lower-is-better",
      noiseThresholdPct: 0.5,
    },
    "clientSqlStatements",
  ),
  ...probeMetricDescriptors,
];
