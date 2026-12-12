import type { ExecSql } from "../../data/sqlite/sqlSchema";

/**
 * Whether the incident sink takes incidents, and for which identity scope.
 *
 * - `active`: an incident is written when the database is ready and buffered
 *   until it is.
 * - `retired`: the host ended an identity scope. Work that scope started can
 *   still report after it, so an incident is written only to a database that is
 *   ready when it arrives and is otherwise dropped: a buffered one would be
 *   flushed into whichever identity's database opens next. A database other
 *   than the one open at retirement becoming ready makes the sink active again.
 * - `disposed`: recording has ended for good.
 *
 * `scope` tags async work, so a write or flush that began in an earlier scope
 * cannot buffer, retry, or notify listeners in a later one.
 */
export type SecurityIncidentSinkState =
  | { readonly scope: number; readonly status: "active" }
  | {
      readonly retiredExecSql: ExecSql | null;
      readonly scope: number;
      readonly status: "retired";
    }
  | { readonly scope: number; readonly status: "disposed" };

export type SecurityIncidentSinkEvent =
  | { readonly execSql: ExecSql; readonly type: "database-ready" }
  | { readonly type: "dispose" }
  | { readonly execSql: ExecSql | null; readonly type: "retire" };

export const INITIAL_SECURITY_INCIDENT_SINK_STATE: SecurityIncidentSinkState = {
  scope: 0,
  status: "active",
};

export function transitionSecurityIncidentSink(
  state: SecurityIncidentSinkState,
  event: SecurityIncidentSinkEvent,
): SecurityIncidentSinkState {
  if (state.status === "disposed") return state;
  switch (event.type) {
    case "database-ready":
      return state.status === "retired" &&
        event.execSql !== state.retiredExecSql
        ? { scope: state.scope, status: "active" }
        : state;
    case "dispose":
      return { scope: state.scope, status: "disposed" };
    case "retire":
      return {
        retiredExecSql: event.execSql,
        scope: state.scope + 1,
        status: "retired",
      };
  }
}
