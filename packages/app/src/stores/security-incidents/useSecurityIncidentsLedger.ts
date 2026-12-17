import type {
  SecurityIncident,
  SecurityIncidentObjectKind,
} from "@tearleads/client-sdk";
import type { EngineSecurityIncidentSummary } from "@tearleads/core/engine-wasm";
import { isKeyingVerificationCode } from "@tearleads/crypto";
import { useEffect, useReducer, useRef, useState } from "react";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import {
  INITIAL_SECURITY_INCIDENTS_STATE,
  type SecurityIncidentsState,
  transitionSecurityIncidents,
} from "./securityIncidentsState";

/** What a scope reads as until its own ledger read has started. */
const SCOPE_PENDING_STATE: SecurityIncidentsState = {
  requestId: 0,
  status: "loading",
};

const OBJECT_KIND_MAP: ReadonlyMap<string, SecurityIncidentObjectKind> =
  new Map<string, SecurityIncidentObjectKind>([
    ["blob", "blob"],
    ["container", "container"],
    ["document", "document"],
    ["principal", "principal"],
    ["user", "user"],
    ["unknown", "unknown"],
  ]);

export function mapEngineSecurityIncident(
  incident: EngineSecurityIncidentSummary,
): SecurityIncident {
  const objectKind: SecurityIncidentObjectKind =
    OBJECT_KIND_MAP.get(incident.objectKind) ?? "unknown";
  const code: SecurityIncident["code"] = isKeyingVerificationCode(incident.code)
    ? incident.code
    : "unrecognized_verification_code";
  return {
    ...incident,
    code,
    objectKind,
  };
}

/**
 * The security incidents this device recorded in its local ledger, newest
 * first, read again whenever the SDK records another one. Each identity's
 * database holds its own ledger, so a change of database scope reads anew.
 * Mounted once by `SecurityIncidentsProvider`; read it with `useSecurityIncidents`.
 */
export function useSecurityIncidentsLedger(): SecurityIncidentsState {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const scopeKey = useTearleadsRuntime().state.domainScope;
  const [state, dispatch] = useReducer(
    transitionSecurityIncidents,
    INITIAL_SECURITY_INCIDENTS_STATE,
  );
  const nextRequestIdRef = useRef(0);
  // The scope the reducer's state was read for. Until the effect below starts
  // reading a new scope, the previous identity's ledger is not shown for it.
  const [readScope, setReadScope] = useState<unknown>(undefined);

  useEffect(() => {
    let active = true;
    if (engineClient) {
      const read = (type: "scope-changed" | "read-requested") => {
        const requestId = ++nextRequestIdRef.current;
        dispatch({ requestId, type });
        void engineClient.dispatch({ method: "listSecurityIncidents" }).then(
          (response) => {
            if (!active) return;
            const incidents =
              response.kind === "securityIncidents"
                ? response.incidents.map(mapEngineSecurityIncident)
                : [];
            dispatch({ incidents, requestId, type: "read-finished" });
          },
          () => {
            if (active) dispatch({ requestId, type: "read-failed" });
          },
        );
      };
      const unsubscribe = engineClient.subscribe("system-monitor", () =>
        read("read-requested"),
      );
      setReadScope(() => scopeKey);
      read("scope-changed");
      return () => {
        active = false;
        unsubscribe();
      };
    }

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
    setReadScope(() => scopeKey);
    read("scope-changed");
    return () => {
      active = false;
      unsubscribe();
    };
  }, [engineClient, scopeKey, tearleads]);

  return readScope === scopeKey ? state : SCOPE_PENDING_STATE;
}
