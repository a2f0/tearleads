import {
  matchingCanaryAggregatePair,
  sharedCanaryMaxPair,
  sharedCanarySumPair,
  sharedScenarioSumPair,
} from "./descriptorPickers";
import {
  buildMetricDescriptor,
  type MetricDescriptor,
  type MetricDimension,
} from "./metricDescriptor";
import { probeMetricDescriptors } from "./probeDescriptors";
import type {
  EpochCanariesMetrics,
  EpochCanaryEntry,
  EpochScenarioEntry,
  EpochScenariosMetrics,
  EpochSnapshot,
} from "./schema";

type SharedCanaryField = Exclude<
  keyof EpochCanaryEntry & keyof EpochCanariesMetrics,
  "canary"
>;
type SharedScenarioField = Exclude<
  keyof EpochScenarioEntry & keyof EpochScenariosMetrics,
  "scenario"
>;

const simpleSpecs: readonly (readonly [
  key: string,
  dimension: MetricDimension,
  label: string,
  unit: string,
  direction: "lower-is-better" | "neutral",
  pick: (s: EpochSnapshot) => number | null | undefined,
])[] = [
  [
    "inventory.postgres.tables",
    "Schema",
    "API Postgres tables",
    "tables",
    "neutral",
    (s) => s.inventory?.postgres.tables,
  ],
  [
    "inventory.postgres.indexes",
    "Schema",
    "API Postgres indexes",
    "indexes",
    "neutral",
    (s) => s.inventory?.postgres.indexes,
  ],
  [
    "inventory.postgres.duplicateIndexes",
    "Schema",
    "API duplicate indexes",
    "indexes",
    "lower-is-better",
    (s) => s.inventory?.postgres.duplicateIndexes,
  ],
  [
    "inventory.sqlite.totalTables",
    "Schema",
    "Client SQLite tables",
    "tables",
    "neutral",
    (s) => s.inventory?.sqlite.totalTables,
  ],
  [
    "inventory.openapi.unreadLeads",
    "Schema",
    "Unread 2xx OpenAPI fields",
    "fields",
    "lower-is-better",
    (s) => s.inventory?.openapi.unreadResponseFieldLeads,
  ],
  [
    "inventory.canaries.driftedPhases",
    "Schema",
    "Drifted canary ceilings",
    "phases",
    "lower-is-better",
    (s) => s.inventory?.canaries.driftedPhases,
  ],
];

const canarySpecs: readonly (readonly [
  key: string,
  dimension: MetricDimension,
  label: string,
  unit: string,
  noiseThresholdPct: number,
  mode:
    | { readonly kind: "sum"; readonly field: SharedCanaryField }
    | { readonly kind: "max"; readonly field: SharedCanaryField }
    | {
        readonly kind: "aggregate";
        readonly pick: (c: EpochCanariesMetrics) => number | null;
      },
])[] = [
  [
    "canaries.requests",
    "Wire",
    "Canary requests",
    "reqs",
    0,
    { kind: "sum", field: "requests" },
  ],
  [
    "canaries.requestBytes",
    "Wire",
    "Canary request bytes",
    "B",
    0.5,
    { kind: "sum", field: "requestBytes" },
  ],
  [
    "canaries.responseBytes",
    "Wire",
    "Canary response bytes",
    "B",
    0.5,
    { kind: "sum", field: "responseBytes" },
  ],
  [
    "canaries.redundantBytes",
    "Wire",
    "Canary redundant response bytes",
    "B",
    0.5,
    { kind: "sum", field: "redundantBytes" },
  ],
  [
    "canaries.exactHeadRereads",
    "Wire",
    "Exact-head policy re-reads",
    "reads",
    0,
    { kind: "sum", field: "exactHeadRereads" },
  ],
  [
    "canaries.apiStatements",
    "API DB",
    "Canary API SQL statements",
    "stmts",
    0.5,
    { kind: "sum", field: "apiStatements" },
  ],
  [
    "canaries.apiTxStatements",
    "API DB",
    "Canary API in-tx statements",
    "stmts",
    0.5,
    { kind: "sum", field: "apiTxStatements" },
  ],
  [
    "canaries.apiLockHoldStatements",
    "API DB",
    "Canary API lock-hold statements",
    "stmts",
    0.5,
    { kind: "aggregate", pick: (c) => c.apiLockHoldStatements },
  ],
  [
    "canaries.apiPureReadRepeats",
    "API DB",
    "Canary API pure read repeats",
    "repeats",
    1,
    { kind: "sum", field: "apiPureReadRepeats" },
  ],
  [
    "canaries.clientSqlStatements",
    "Client SQLite",
    "Canary client SQLite statements",
    "stmts",
    1,
    { kind: "sum", field: "clientSqlStatements" },
  ],
  [
    "canaries.clientSqlTxControls",
    "Client SQLite",
    "Canary SQLite tx controls",
    "stmts",
    1,
    { kind: "aggregate", pick: (c) => c.clientSqlTxControls },
  ],
  [
    "canaries.clientSqlDurationMs",
    "Client SQLite",
    "Canary SQLite total duration",
    "ms",
    5,
    { kind: "aggregate", pick: (c) => c.clientSqlDurationMs },
  ],
  [
    "canaries.clientSqlMaxHoldMs",
    "Client SQLite",
    "Canary SQLite max lock hold",
    "ms",
    10,
    { kind: "max", field: "clientSqlMaxHoldMs" },
  ],
];

const planSpecs: readonly (readonly [
  key: string,
  label: string,
  pick: (s: EpochSnapshot) => number | undefined,
])[] = [
  [
    "plans.seqScanQueries",
    "Postgres generic Seq Scans",
    (s) => s.plans?.seqScanQueries,
  ],
  [
    "plans.sortQueries",
    "Postgres generic Sort plans",
    (s) => s.plans?.sortQueries,
  ],
  [
    "plans.materializeQueries",
    "Postgres generic Materialize plans",
    (s) => s.plans?.materializeQueries,
  ],
];

const scenarioSpecs: readonly (readonly [
  key: string,
  label: string,
  unit: string,
  noiseThresholdPct: number,
  field: SharedScenarioField,
])[] = [
  [
    "scenarios.requests",
    "Bob-and-Alice HTTP requests",
    "reqs",
    0.5,
    "requests",
  ],
  [
    "scenarios.apiStatements",
    "Bob-and-Alice API statements",
    "stmts",
    0.5,
    "apiStatements",
  ],
  [
    "scenarios.pureReadRepeats",
    "Bob-and-Alice pure read repeats",
    "repeats",
    1,
    "pureReadRepeats",
  ],
  [
    "scenarios.clientSqlStatements",
    "Bob-and-Alice client SQLite",
    "stmts",
    0.5,
    "clientSqlStatements",
  ],
];

/** Canonical cross-dimension scorecard tracked across every epoch snapshot. */
export const epochMetricDescriptors: readonly MetricDescriptor[] = [
  ...simpleSpecs.map(([key, dimension, label, unit, direction, pick]) =>
    buildMetricDescriptor(
      { key, dimension, label, unit, direction, noiseThresholdPct: 0 },
      pick,
    ),
  ),
  ...canarySpecs.map(
    ([key, dimension, label, unit, noiseThresholdPct, mode]) => {
      const meta = { key, dimension, label, unit, noiseThresholdPct };
      if (mode.kind === "aggregate") {
        return buildMetricDescriptor(
          meta,
          (s) => (s.canaries ? mode.pick(s.canaries) : undefined),
          (b, a) => matchingCanaryAggregatePair(b, a, mode.pick),
        );
      }
      const pairFn =
        mode.kind === "sum" ? sharedCanarySumPair : sharedCanaryMaxPair;
      return buildMetricDescriptor(
        meta,
        (s) => s.canaries?.[mode.field],
        (b, a) =>
          pairFn(
            b,
            a,
            (c) => c[mode.field],
            (e) => e[mode.field],
          ),
      );
    },
  ),
  ...planSpecs.map(([key, label, pick]) =>
    buildMetricDescriptor(
      {
        key,
        dimension: "Plans",
        label,
        unit: "queries",
        noiseThresholdPct: 0,
      },
      pick,
    ),
  ),
  ...scenarioSpecs.map(([key, label, unit, noiseThresholdPct, field]) =>
    buildMetricDescriptor(
      { key, dimension: "Scenarios", label, unit, noiseThresholdPct },
      (s) => s.scenarios?.[field],
      (b, a) =>
        sharedScenarioSumPair(
          b,
          a,
          (s) => s[field],
          (e) => e[field],
        ),
    ),
  ),
  ...probeMetricDescriptors,
];
