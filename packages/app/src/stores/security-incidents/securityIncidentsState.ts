import type { SecurityIncident } from "@tearleads/client-sdk";

/**
 * The local security-incident ledger as one pane reads it. `requestId` names
 * the newest read asked for, so only that read can settle the state; an older
 * read still in flight when an incident arrives is ignored.
 */
export type SecurityIncidentsState =
  | { readonly status: "loading"; readonly requestId: number }
  /** The local database is closed or still opening, so there is no ledger. */
  | { readonly status: "unavailable"; readonly requestId: number }
  | {
      readonly status: "ready";
      readonly incidents: ReadonlyArray<SecurityIncident>;
      readonly requestId: number;
    };

export type SecurityIncidentsEvent =
  /** The database scope changed: forget the old ledger and read anew. */
  | { readonly type: "scope-changed"; readonly requestId: number }
  /** A new incident was recorded, so read the ledger again. */
  | { readonly type: "read-requested"; readonly requestId: number }
  | {
      readonly type: "read-finished";
      readonly requestId: number;
      /** `null` when the local database was unavailable. */
      readonly incidents: ReadonlyArray<SecurityIncident> | null;
    }
  | { readonly type: "read-failed"; readonly requestId: number };

export const INITIAL_SECURITY_INCIDENTS_STATE: SecurityIncidentsState = {
  requestId: 0,
  status: "loading",
};

export function transitionSecurityIncidents(
  state: SecurityIncidentsState,
  event: SecurityIncidentsEvent,
): SecurityIncidentsState {
  switch (event.type) {
    case "scope-changed":
      return { requestId: event.requestId, status: "loading" };
    case "read-requested":
      return { ...state, requestId: event.requestId };
    case "read-finished":
      if (event.requestId !== state.requestId) return state;
      return event.incidents === null
        ? { requestId: state.requestId, status: "unavailable" }
        : {
            incidents: event.incidents,
            requestId: state.requestId,
            status: "ready",
          };
    case "read-failed":
      // A read that fails, such as while the database closes, keeps the
      // incidents already shown; the next recorded incident reads again.
      if (event.requestId !== state.requestId) return state;
      return state.status === "loading"
        ? { requestId: state.requestId, status: "unavailable" }
        : state;
  }
}
