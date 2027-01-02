import { useEffect, useReducer, useRef } from "react";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { useOrganizationReadModelDemand } from "../../providers/sdk/useOrganizationReadModelDemand";
import { watchRosterNames } from "./memberNames";
import {
  INACTIVE_ORGANIZATION_ROSTER_NAMES,
  type OrganizationRosterNamesState,
  transitionOrganizationRosterNames,
} from "./organizationRosterNamesState";

/**
 * The signed-in organization's roster with the roster profile names this
 * device holds for it. The roster comes from the locally projected directory,
 * refreshed through the same demand-scoped read-model catch-up Explorer uses;
 * this hook never reconciles with the server itself. Names come from roster
 * profile documents already on this device (readable by every organization
 * member via the Roster Profiles independent root). A read-model revision or a
 * changed contact reloads in place, keeping the loaded roster on screen until
 * the reload lands.
 */
export function useOrganizationRosterNames(input: {
  readonly enabled: boolean;
  /** Logged with any failure to read the roster or its names. */
  readonly failureMessage: string;
}): OrganizationRosterNamesState {
  const { enabled, failureMessage } = input;
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const appData = useTearleadsRuntime();
  const demand = useOrganizationReadModelDemand({ appData, enabled });
  const { isAuthenticated, organizationId, userId } = appData.auth;
  const scopeKey =
    enabled &&
    isAuthenticated &&
    typeof organizationId === "string" &&
    typeof userId === "string" &&
    appData.infra.dbStatus === "ready"
      ? `${appData.state.domainScope.id}\0${organizationId}\0${userId}`
      : null;
  const projectionRef = useRef(demand.projection);
  projectionRef.current = demand.projection;
  const [state, dispatch] = useReducer(
    transitionOrganizationRosterNames,
    INACTIVE_ORGANIZATION_ROSTER_NAMES,
  );

  useEffect(() => {
    dispatch({ scopeKey, type: "scopeChanged" });
    if (!engineClient || !scopeKey || !organizationId || !userId) return;
    const roster = demand.revision > 0 ? projectionRef.current : undefined;
    return watchRosterNames(
      { engineClient, organizationId, roster, userId },
      {
        onFailure: (error, superseded) => {
          tearleads.logError(failureMessage, error);
          if (!superseded) dispatch({ scopeKey, type: "failed" });
        },
        onNames: (names, loaded) => {
          const directory = loaded?.directory ?? null;
          dispatch({ directory, names, scopeKey, type: "loaded" });
        },
      },
    );
  }, [
    demand.revision,
    engineClient,
    failureMessage,
    organizationId,
    scopeKey,
    tearleads,
    userId,
  ]);

  // The scope can change in this render, before the effect reports it.
  return transitionOrganizationRosterNames(state, {
    scopeKey,
    type: "scopeChanged",
  });
}
