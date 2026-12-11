import { useEffect, useReducer, useRef } from "react";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import {
  INITIAL_SECURITY_INCIDENTS_STATE,
  type SecurityIncidentsState,
  transitionSecurityIncidents,
} from "./securityIncidentsState";

/**
 * The security incidents this device recorded in its local ledger, newest
 * first, read again whenever the SDK records another one. Each identity's
 * database holds its own ledger, so a change of database scope reads anew.
 * Mounted once by `SecurityIncidentsProvider`; read it with `useSecurityIncidents`.
 */
export function useSecurityIncidentsLedger(): SecurityIncidentsState {
  const tearleads = useTearleads();
  const scopeKey = useTearleadsRuntime().state.domainScope;
  const [state, dispatch] = useReducer(
    transitionSecurityIncidents,
    INITIAL_SECURITY_INCIDENTS_STATE,
  );
  const nextRequestIdRef = useRef(0);

  useEffect(() => {
    let active = true;
    const ledger = tearleads.securityIncidents;
    const read = (type: "scope-changed" | "read-requested") => {
      const requestId = ++nextRequestIdRef.current;
      dispatch({ requestId, type });
      void ledger.list().then(
        (incidents) => {
          if (active) dispatch({ incidents, requestId, type: "read-finished" });
        },
        () => {
          if (active) dispatch({ requestId, type: "read-failed" });
        },
      );
    };
    const unsubscribe = ledger.subscribe(() => read("read-requested"));
    read("scope-changed");
    return () => {
      active = false;
      unsubscribe();
    };
  }, [scopeKey, tearleads]);

  return state;
}
