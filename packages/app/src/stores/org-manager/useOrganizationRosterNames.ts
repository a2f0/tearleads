import { useEffect, useReducer, useRef } from "react";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { useOrganizationReadModelDemand } from "../../providers/sdk/useOrganizationReadModelDemand";
import {
  INACTIVE_ORGANIZATION_ROSTER_NAMES,
  type OrganizationRosterNamesState,
  transitionOrganizationRosterNames,
} from "./organizationRosterNamesState";
import {
  getLocalRosterProfileDisplayNames,
  getRosterProfileBindingsByLocalId,
  getRosterProfileDocumentIds,
} from "./rosterProfileDisplayNames";

const NO_NAMES: ReadonlyMap<string, string> = new Map();

/**
 * The signed-in organization's roster with the roster profile names this
 * device holds for it. The roster comes from the locally projected directory,
 * refreshed through the same demand-scoped read-model catch-up Explorer uses;
 * this hook never reconciles with the server itself. Names come from roster
 * profile documents already on this device, and only an organization admin is
 * bound to them, matching what Explorer's attribution shows. A read-model
 * revision or a changed profile document reloads in place, keeping the loaded
 * roster on screen until the reload lands.
 */
export function useOrganizationRosterNames(input: {
  readonly enabled: boolean;
  /** Logged with any failure to read the roster or its names. */
  readonly failureMessage: string;
}): OrganizationRosterNamesState {
  const { enabled, failureMessage } = input;
  const tearleads = useTearleads();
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
    if (scopeKey === null || typeof organizationId !== "string") return;
    let cancelled = false;
    let sequence = 0;
    let unsubscribe: () => void = () => undefined;
    const reportFailure = (error: unknown, superseded = false) => {
      if (cancelled) return;
      tearleads.logError(failureMessage, error);
      // A newer reload is still in flight and decides the outcome.
      if (!superseded) dispatch({ scopeKey, type: "failed" });
    };
    const projection =
      demand.revision > 0
        ? Promise.resolve(projectionRef.current)
        : tearleads.organizations.loadLocalDirectoryAndGroups();

    void projection
      .then((directoryAndGroups) => {
        if (cancelled) return;
        const directory =
          directoryAndGroups?.directory.organizationId === organizationId
            ? directoryAndGroups.directory
            : null;
        const bindings = directory?.currentUser.isOrgAdmin
          ? getRosterProfileBindingsByLocalId({
              organizationId,
              users: directory.users,
            })
          : new Map();
        const profileDocumentIds = getRosterProfileDocumentIds(bindings);
        const reload = async () => {
          const current = ++sequence;
          try {
            const names =
              bindings.size === 0
                ? NO_NAMES
                : getLocalRosterProfileDisplayNames({
                    documents: await tearleads.documents.list({
                      documentKind: "contact",
                    }),
                    profileBindingsByLocalId: bindings,
                  });
            if (!cancelled && current === sequence) {
              dispatch({ directory, names, scopeKey, type: "loaded" });
            }
          } catch (error) {
            reportFailure(error, current !== sequence);
          }
        };
        if (profileDocumentIds.size > 0) {
          unsubscribe = tearleads.documents.subscribe((document) => {
            if (
              document.documentId &&
              profileDocumentIds.has(document.documentId)
            ) {
              void reload();
            }
          });
        }
        return reload();
      })
      .catch(reportFailure);

    return () => {
      cancelled = true;
      sequence += 1;
      unsubscribe();
    };
  }, [demand.revision, failureMessage, organizationId, scopeKey, tearleads]);

  // The scope can change in this render, before the effect reports it.
  return transitionOrganizationRosterNames(state, {
    scopeKey,
    type: "scopeChanged",
  });
}
