import { type Dispatch, useEffect, useReducer, useRef } from "react";
import { useOptionalEngineHost } from "../../providers/engine/EngineProvider";
import { listEngineAllDocuments } from "../../providers/engine/engineDocumentQueries";
import { projectEngineDirectoryAndGroups } from "../../providers/engine/engineOrgReadModelAdapter";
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
async function loadLocalDirectoryForRosterNames(input: {
  readonly engineClient: ReturnType<
    typeof useOptionalEngineHost
  > extends infer H
    ? H extends { readonly client: infer C }
      ? C | null
      : null
    : null;
  readonly organizationId: string;
  readonly tearleads: ReturnType<typeof useTearleads>;
  readonly userId: string | null;
}) {
  const { engineClient, organizationId, tearleads, userId } = input;
  if (!engineClient) {
    return tearleads.organizations.loadLocalDirectoryAndGroups();
  }
  const res = await engineClient.dispatch({
    method: "getOrgReadModel",
    organizationId,
    ...(typeof userId === "string" ? { requesterUserId: userId } : {}),
  });
  return res.kind === "orgReadModel"
    ? projectEngineDirectoryAndGroups(res.readModel, userId)
    : null;
}

async function loadContactDocumentsForRosterNames(
  engineClient:
    | NonNullable<ReturnType<typeof useOptionalEngineHost>>["client"]
    | null,
  tearleads: ReturnType<typeof useTearleads>,
) {
  if (!engineClient) {
    return tearleads.documents.list({ documentKind: "contact" });
  }
  const rows = await listEngineAllDocuments(engineClient, {
    documentKind: "contact",
  });
  return { rows, totalCount: rows.length };
}

function subscribeRosterProfileDocuments(input: {
  readonly engineClient:
    | NonNullable<ReturnType<typeof useOptionalEngineHost>>["client"]
    | null;
  readonly onChange: () => void;
  readonly profileDocumentIds: ReadonlySet<string>;
  readonly tearleads: ReturnType<typeof useTearleads>;
}): () => void {
  const { engineClient, onChange, profileDocumentIds, tearleads } = input;
  if (profileDocumentIds.size === 0) return () => undefined;
  if (engineClient) {
    return engineClient.subscribe("contacts", onChange);
  }
  return tearleads.documents.subscribe((document) => {
    if (document.documentId && profileDocumentIds.has(document.documentId)) {
      onChange();
    }
  });
}

function startRosterNamesEffect(input: {
  readonly demandRevision: number;
  readonly dispatch: Dispatch<
    Parameters<typeof transitionOrganizationRosterNames>[1]
  >;
  readonly engineClient:
    | NonNullable<ReturnType<typeof useOptionalEngineHost>>["client"]
    | null;
  readonly failureMessage: string;
  readonly organizationId: string;
  readonly projection: ReturnType<
    typeof useOrganizationReadModelDemand
  >["projection"];
  readonly scopeKey: string;
  readonly tearleads: ReturnType<typeof useTearleads>;
  readonly userId: string | null;
}): () => void {
  const {
    demandRevision,
    dispatch,
    engineClient,
    failureMessage,
    organizationId,
    projection: cachedProjection,
    scopeKey,
    tearleads,
    userId,
  } = input;
  let cancelled = false;
  let sequence = 0;
  let unsubscribe: () => void = () => undefined;
  const reportFailure = (error: unknown, superseded = false) => {
    if (cancelled) return;
    tearleads.logError(failureMessage, error);
    if (!superseded) dispatch({ scopeKey, type: "failed" });
  };
  const projection =
    demandRevision > 0
      ? Promise.resolve(cachedProjection)
      : loadLocalDirectoryForRosterNames({
          engineClient,
          organizationId,
          tearleads,
          userId,
        });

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
      const reload = async () => {
        const current = ++sequence;
        try {
          const names =
            bindings.size === 0
              ? NO_NAMES
              : getLocalRosterProfileDisplayNames({
                  documents: await loadContactDocumentsForRosterNames(
                    engineClient,
                    tearleads,
                  ),
                  profileBindingsByLocalId: bindings,
                });
          if (!cancelled && current === sequence) {
            dispatch({ directory, names, scopeKey, type: "loaded" });
          }
        } catch (error) {
          reportFailure(error, current !== sequence);
        }
      };
      unsubscribe = subscribeRosterProfileDocuments({
        engineClient,
        onChange: () => {
          void reload();
        },
        profileDocumentIds: getRosterProfileDocumentIds(bindings),
        tearleads,
      });
      return reload();
    })
    .catch(reportFailure);

  return () => {
    cancelled = true;
    sequence += 1;
    unsubscribe();
  };
}

export function useOrganizationRosterNames(input: {
  readonly enabled: boolean;
  /** Logged with any failure to read the roster or its names. */
  readonly failureMessage: string;
}): OrganizationRosterNamesState {
  const { enabled, failureMessage } = input;
  const tearleads = useTearleads();
  const engineClient = useOptionalEngineHost()?.client ?? null;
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
    return startRosterNamesEffect({
      demandRevision: demand.revision,
      dispatch,
      engineClient,
      failureMessage,
      organizationId,
      projection: projectionRef.current,
      scopeKey,
      tearleads,
      userId: typeof userId === "string" ? userId : null,
    });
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
