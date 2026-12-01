import {
  type DatabaseRequestScopeObserver,
  type DatabaseStatementObserver,
  observeDatabaseRequestScopes,
  observeDatabaseStatements,
} from "@tearleads/api-shared/statement-observer";
import {
  createStatementRecorder,
  defaultCaptureLimit,
} from "../statements/recorder";
import {
  parseCapture,
  type RouteStatementSummary,
  type StatementCount,
  summarizeCapture,
} from "../statements/summary";

export interface InProcessApiStatementAttribution {
  readonly statements: number;
  readonly txStatements: number;
  readonly transactions: number;
  readonly lockHoldStatements: number;
  readonly sameKeyRepeats: number | null;
  readonly pureReadRepeats: number | null;
  readonly truncated: boolean;
  readonly top: readonly StatementCount[];
  readonly routes: readonly RouteStatementSummary[];
}

export interface ApiStatementObserverSource {
  readonly observeStatements?: (
    observer: DatabaseStatementObserver,
  ) => () => void;
  readonly observeRequestScopes?: (
    observer: DatabaseRequestScopeObserver,
  ) => () => void;
}

function sumCounts(counts: readonly StatementCount[] | null): number | null {
  return counts ? counts.reduce((sum, item) => sum + item.count, 0) : null;
}

/**
 * Observes every ORM statement and completed HTTP request scope in this
 * process until `finish()` is called, returning normalized statement,
 * transaction, lock-hold, repeat, and per-route attribution.
 */
export function captureInProcessApiStatements(
  options?: {
    readonly limit?: number;
    readonly topLimit?: number;
  },
  source: ApiStatementObserverSource = {},
): { finish(): InProcessApiStatementAttribution } {
  const lines: string[] = [];
  const recorder = createStatementRecorder({
    paramHash: true,
    limit: options?.limit ?? defaultCaptureLimit,
    write: (line) => lines.push(line),
    label: () => "window",
  });
  const stopStatements = (
    source.observeStatements ?? observeDatabaseStatements
  )(({ sql, parameters, scope, transaction }) =>
    recorder.statement(sql, parameters, scope, transaction),
  );
  const stopScopes = (
    source.observeRequestScopes ?? observeDatabaseRequestScopes
  )(({ scope, method, route, status }) =>
    recorder.requestScope(scope, { method, route, status }),
  );
  let result: InProcessApiStatementAttribution | undefined;
  return {
    finish() {
      if (result !== undefined) return result;
      stopStatements();
      stopScopes();
      const topLimit = options?.topLimit ?? 15;
      const summary = summarizeCapture(
        parseCapture(lines.join("")),
        Number.MAX_SAFE_INTEGER,
      );
      const group = summary.labels[0];
      result = {
        statements: summary.statements,
        txStatements: summary.txStatements,
        transactions: summary.transactions,
        lockHoldStatements: summary.lockHoldStatements,
        sameKeyRepeats: group ? sumCounts(group.sameKeyRepeats) : 0,
        pureReadRepeats: group ? sumCounts(group.pureReadRepeats) : 0,
        truncated: summary.truncated,
        top: summary.top.slice(0, topLimit),
        routes: summary.routes,
      };
      return result;
    },
  };
}
