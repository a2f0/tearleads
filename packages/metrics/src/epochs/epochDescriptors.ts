/**
 * Canonical performance scorecard descriptors matching
 * `packages/performance/src/epoch/descriptors.ts` and `probeDescriptors.ts`.
 *
 * Kept self-contained inside `packages/metrics` because `packages/performance`
 * forbids inbound TypeScript imports from other workspace packages.
 */

import {
  DIMENSION_ORDER,
  type DimensionName,
  type MetricDirection,
  type MetricSpec,
  nestedNum,
} from "./epochMetricHelpers";
import {
  matchingCanaryAggregatePair,
  sharedCanaryMaxPair,
  sharedCanarySumPair,
  sharedScenarioSumPair,
} from "./epochPairPickers";
import { PROBE_METRIC_SPECS } from "./probeMetricSpecs";

export { DIMENSION_ORDER, type MetricDirection, type MetricSpec };

type PairPickerByKey = (
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  key: string,
) => readonly [number, number] | undefined;

type CanaryRow = readonly [
  fieldKey: string,
  dimension: DimensionName,
  label: string,
  shortLabel: string,
  unit: string,
  noiseThresholdPct: number,
  options?: {
    readonly headline?: true;
    readonly pairPicker?: PairPickerByKey;
  },
];

type ScenarioRow = readonly [
  fieldKey: string,
  label: string,
  shortLabel: string,
  unit: string,
  noiseThresholdPct: number,
  headline?: true,
];

type NestedRow = readonly [
  key: string,
  dimension: DimensionName,
  label: string,
  shortLabel: string,
  unit: string,
  direction: MetricDirection,
  path?: readonly string[],
];

function buildCanarySpec([
  fieldKey,
  dimension,
  label,
  shortLabel,
  unit,
  noiseThresholdPct,
  options,
]: CanaryRow): MetricSpec {
  const pairPicker = options?.pairPicker ?? sharedCanarySumPair;
  return {
    key: `canaries.${fieldKey}`,
    dimension,
    label,
    shortLabel,
    unit,
    direction: "lower-is-better",
    noiseThresholdPct,
    ...(options?.headline ? { headline: true } : {}),
    pick: (s) => nestedNum(s, ["canaries", fieldKey]),
    pickPair: (b, a) => pairPicker(b, a, fieldKey),
  };
}

function buildScenarioSpec([
  fieldKey,
  label,
  shortLabel,
  unit,
  noiseThresholdPct,
  headline,
]: ScenarioRow): MetricSpec {
  return {
    key: `scenarios.${fieldKey}`,
    dimension: "Scenarios",
    label,
    shortLabel,
    unit,
    direction: "lower-is-better",
    noiseThresholdPct,
    ...(headline ? { headline: true } : {}),
    pick: (s) => nestedNum(s, ["scenarios", fieldKey]),
    pickPair: (b, a) => sharedScenarioSumPair(b, a, fieldKey),
  };
}

function buildNestedSpec([
  key,
  dimension,
  label,
  shortLabel,
  unit,
  direction,
  path,
]: NestedRow): MetricSpec {
  const resolvedPath = path ?? key.split(".");
  return {
    key,
    dimension,
    label,
    shortLabel,
    unit,
    direction,
    noiseThresholdPct: 0,
    pick: (s) => nestedNum(s, resolvedPath),
  };
}

const CANARY_ROWS: readonly CanaryRow[] = [
  // Wire
  [
    "requests",
    "Wire",
    "Canary requests",
    "Canary reqs",
    "reqs",
    0,
    { headline: true },
  ],
  [
    "requestBytes",
    "Wire",
    "Canary request bytes",
    "Canary req bytes",
    "B",
    0.5,
  ],
  [
    "responseBytes",
    "Wire",
    "Canary response bytes",
    "Canary resp bytes",
    "B",
    0.5,
  ],
  [
    "redundantBytes",
    "Wire",
    "Canary redundant response bytes",
    "Redundant bytes",
    "B",
    0.5,
  ],
  [
    "exactHeadRereads",
    "Wire",
    "Exact-head policy re-reads",
    "Policy re-reads",
    "reads",
    0,
  ],
  // API DB
  [
    "apiStatements",
    "API DB",
    "Canary API SQL statements",
    "Canary API SQL",
    "stmts",
    0.5,
    { headline: true },
  ],
  [
    "apiTxStatements",
    "API DB",
    "Canary API in-tx statements",
    "API in-tx SQL",
    "stmts",
    0.5,
  ],
  [
    "apiLockHoldStatements",
    "API DB",
    "Canary API lock-hold statements",
    "API lock-hold SQL",
    "stmts",
    0.5,
    { pairPicker: matchingCanaryAggregatePair },
  ],
  [
    "apiPureReadRepeats",
    "API DB",
    "Canary API pure read repeats",
    "API read repeats",
    "repeats",
    1,
  ],
  // Client SQLite
  [
    "clientSqlStatements",
    "Client SQLite",
    "Canary client SQLite statements",
    "Client SQLite",
    "stmts",
    1,
    { headline: true },
  ],
  [
    "clientSqlTxControls",
    "Client SQLite",
    "Canary SQLite tx controls",
    "SQLite tx controls",
    "stmts",
    1,
    { pairPicker: matchingCanaryAggregatePair },
  ],
  [
    "clientSqlDurationMs",
    "Client SQLite",
    "Canary SQLite total duration",
    "SQLite duration",
    "ms",
    5,
    { pairPicker: matchingCanaryAggregatePair },
  ],
  [
    "clientSqlMaxHoldMs",
    "Client SQLite",
    "Canary SQLite max lock hold",
    "SQLite max hold",
    "ms",
    10,
    { pairPicker: sharedCanaryMaxPair },
  ],
];

const SCENARIO_ROWS: readonly ScenarioRow[] = [
  ["requests", "Bob-and-Alice HTTP requests", "Scenario reqs", "reqs", 0.5],
  [
    "apiStatements",
    "Bob-and-Alice API statements",
    "Scenario API SQL",
    "stmts",
    0.5,
    true,
  ],
  [
    "pureReadRepeats",
    "Bob-and-Alice pure read repeats",
    "Scenario repeats",
    "repeats",
    1,
  ],
  [
    "clientSqlStatements",
    "Bob-and-Alice client SQLite",
    "Scenario SQLite",
    "stmts",
    0.5,
  ],
];

const PLAN_AND_SCHEMA_ROWS: readonly NestedRow[] = [
  // Plans
  [
    "plans.seqScanQueries",
    "Plans",
    "Postgres generic Seq Scans",
    "PG Seq Scans",
    "queries",
    "lower-is-better",
  ],
  [
    "plans.sortQueries",
    "Plans",
    "Postgres generic Sort plans",
    "PG Sort plans",
    "queries",
    "lower-is-better",
  ],
  [
    "plans.materializeQueries",
    "Plans",
    "Postgres generic Materialize plans",
    "PG Materialize",
    "queries",
    "lower-is-better",
  ],
  // Schema
  [
    "inventory.postgres.tables",
    "Schema",
    "API Postgres tables",
    "PG tables",
    "tables",
    "neutral",
  ],
  [
    "inventory.postgres.indexes",
    "Schema",
    "API Postgres indexes",
    "PG indexes",
    "indexes",
    "neutral",
  ],
  [
    "inventory.postgres.duplicateIndexes",
    "Schema",
    "API duplicate indexes",
    "Dup indexes",
    "indexes",
    "lower-is-better",
  ],
  [
    "inventory.sqlite.totalTables",
    "Schema",
    "Client SQLite tables",
    "SQLite tables",
    "tables",
    "neutral",
  ],
  [
    "inventory.openapi.unreadLeads",
    "Schema",
    "Unread 2xx OpenAPI fields",
    "Unread OpenAPI",
    "fields",
    "lower-is-better",
    ["inventory", "openapi", "unreadResponseFieldLeads"],
  ],
  [
    "inventory.canaries.driftedPhases",
    "Schema",
    "Drifted canary ceilings",
    "Drifted ceilings",
    "phases",
    "lower-is-better",
  ],
];

export const METRIC_SPECS: readonly MetricSpec[] = [
  ...CANARY_ROWS.map(buildCanarySpec),
  ...SCENARIO_ROWS.map(buildScenarioSpec),
  ...PROBE_METRIC_SPECS,
  ...PLAN_AND_SCHEMA_ROWS.map(buildNestedSpec),
];
