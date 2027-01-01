import type { RunClientSql } from "../canaries/report";
import {
  capturedRange,
  diffMetricMap,
  pairByKey,
  type Range,
  sameRange,
  sortedKeys,
  summaryPairChanged,
  valueRange,
} from "../profileSummary";
import type { StatementSummary } from "../statements/summary";
import type { ScenarioHttpSummary } from "./httpCapture";

export interface ScenarioSample {
  readonly scenario: string;
  readonly status: "passed" | "failed" | "timed-out" | "unprofiled";
  readonly wallMs: number;
  readonly http: ScenarioHttpSummary | null;
  readonly statements:
    | { readonly status: "off" }
    | { readonly status: "missing"; readonly capture: string }
    | {
        readonly status: "captured";
        readonly capture: string;
        readonly summary: StatementSummary;
      };
  readonly clientSql?: RunClientSql;
}

export interface ScenarioRouteSummary {
  readonly count: Range;
  readonly conflicts: Range;
  readonly requestBytes: Range;
  readonly responseBytes: Range;
}

export interface ScenarioSummary {
  readonly scenario: string;
  readonly samples: number;
  readonly wallMs: Range;
  readonly requests: Range;
  readonly conflicts: Range;
  readonly requestBytes: Range;
  readonly responseBytes: Range;
  readonly serverMs: Range;
  readonly manifestCitations: Range;
  readonly apiStatements: Range | null;
  readonly pureReadRepeats: Range | null;
  readonly clientStatements: Range | null;
  readonly byRoute: Readonly<Record<string, ScenarioRouteSummary>>;
  readonly operations: Readonly<Record<string, number>>;
  readonly errorCodes: Readonly<Record<string, number>>;
}

export interface ScenarioRouteChange {
  readonly route: string;
  readonly before: ScenarioRouteSummary;
  readonly after: ScenarioRouteSummary;
}

export interface ScenarioChange {
  readonly scenario: string;
  readonly before: ScenarioSummary | null;
  readonly after: ScenarioSummary | null;
  readonly routes: readonly ScenarioRouteChange[];
}

function pureRepeatsTotal(run: ScenarioSample): number | undefined {
  if (run.statements.status !== "captured") return undefined;
  const { summary } = run.statements;
  if (!summary.paramHashes) return undefined;
  if (summary.routes.length > 0) {
    return summary.routes.reduce(
      (sum, route) => sum + (route.pureReadRepeats ?? 0),
      0,
    );
  }
  let total = 0;
  for (const label of summary.labels) {
    for (const repeat of label.pureReadRepeats ?? []) {
      total += repeat.count;
    }
  }
  return total;
}

function mergeMaxCounts(
  maps: readonly Readonly<Record<string, number>>[],
): Record<string, number> {
  const merged = new Map<string, number>();
  for (const map of maps) {
    for (const [key, value] of Object.entries(map)) {
      merged.set(key, Math.max(merged.get(key) ?? 0, value));
    }
  }
  return Object.fromEntries(
    [...merged.entries()].sort(
      ([aKey, aVal], [bKey, bVal]) =>
        bVal - aVal || (aKey < bKey ? -1 : aKey > bKey ? 1 : 0),
    ),
  );
}

/** Groups passing scenario runs by name and reduces metrics to min..max ranges. */
export function summarizeScenarios(
  runs: readonly ScenarioSample[],
): ScenarioSummary[] {
  const groups = new Map<string, ScenarioSample[]>();
  for (const run of runs) {
    if (run.status !== "passed" || !run.http) continue;
    const list = groups.get(run.scenario) ?? [];
    list.push(run);
    groups.set(run.scenario, list);
  }
  return [...groups.entries()].map(([scenario, group]) => {
    const https = group.flatMap((run) => (run.http ? [run.http] : []));
    const allRoutes = sortedKeys(
      https.flatMap((http) => Object.keys(http.byRoute)),
    );
    return {
      scenario,
      samples: group.length,
      wallMs: valueRange(group.map((run) => run.wallMs)),
      requests: valueRange(https.map((http) => http.requests)),
      conflicts: valueRange(https.map((http) => http.conflicts)),
      requestBytes: valueRange(https.map((http) => http.requestBytes)),
      responseBytes: valueRange(https.map((http) => http.responseBytes)),
      serverMs: valueRange(https.map((http) => http.serverMs)),
      manifestCitations: valueRange(
        https.map((http) => http.manifestCitations),
      ),
      apiStatements: capturedRange(
        group.map((run) =>
          run.statements.status === "captured"
            ? run.statements.summary.statements
            : undefined,
        ),
      ),
      pureReadRepeats: capturedRange(group.map(pureRepeatsTotal)),
      clientStatements: capturedRange(
        group.map((run) =>
          run.clientSql?.status === "captured"
            ? run.clientSql.summary.statements
            : undefined,
        ),
      ),
      byRoute: Object.fromEntries(
        allRoutes.map((route) => {
          const entries = https.map((http) => http.byRoute[route]);
          return [
            route,
            {
              count: valueRange(entries.map((entry) => entry?.count ?? 0)),
              conflicts: valueRange(
                entries.map((entry) => entry?.conflicts ?? 0),
              ),
              requestBytes: valueRange(
                entries.map((entry) => entry?.requestBytes ?? 0),
              ),
              responseBytes: valueRange(
                entries.map((entry) => entry?.responseBytes ?? 0),
              ),
            },
          ];
        }),
      ),
      operations: mergeMaxCounts(https.map((http) => http.operations)),
      errorCodes: mergeMaxCounts(https.map((http) => http.errorCodes)),
    };
  });
}

const zero: Range = { min: 0, max: 0 };
const absentRoute: ScenarioRouteSummary = {
  count: zero,
  conflicts: zero,
  requestBytes: zero,
  responseBytes: zero,
};
const sameRoute = (a: ScenarioRouteSummary, b: ScenarioRouteSummary) =>
  sameRange(a.count, b.count) &&
  sameRange(a.conflicts, b.conflicts) &&
  sameRange(a.requestBytes, b.requestBytes) &&
  sameRange(a.responseBytes, b.responseBytes);

/** Pairs scenario summaries by name; unmatched scenarios pair with null. */
export function compareScenarios(
  before: readonly ScenarioSummary[],
  after: readonly ScenarioSummary[],
): ScenarioChange[] {
  return pairByKey(before, after, (item) => item.scenario).map(([was, now]) => {
    const scenario = (now ?? was)?.scenario;
    if (!scenario) throw new Error("A scenario pair is empty.");
    return {
      scenario,
      before: was,
      after: now,
      routes: diffMetricMap(
        was?.byRoute,
        now?.byRoute,
        absentRoute,
        sameRoute,
      ).map(({ key, before: prev, after: next }) => ({
        route: key,
        before: prev,
        after: next,
      })),
    };
  });
}

/** Whether a pair changed in requests, conflicts, bytes, SQL counts, or presence. */
export function scenarioChanged(change: ScenarioChange): boolean {
  return summaryPairChanged(
    change,
    change.routes.length > 0,
    (before, after) => [
      [before.requests, after.requests],
      [before.conflicts, after.conflicts],
      [before.requestBytes, after.requestBytes],
      [before.responseBytes, after.responseBytes],
    ],
    (before, after) => [
      [before.apiStatements, after.apiStatements],
      [before.pureReadRepeats, after.pureReadRepeats],
      [before.clientStatements, after.clientStatements],
    ],
  );
}
