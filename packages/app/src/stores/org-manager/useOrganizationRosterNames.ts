import type { EngineClient } from "@tearleads/client-sdk";
import {
  projectEngineDirectoryAndGroups,
  resolveEngineDisplayIdentities,
} from "@tearleads/client-sdk/engine-workflows";
import { type Dispatch, useEffect, useReducer, useRef } from "react";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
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
 * profile documents already on this device (readable by every organization
 * member via the Roster Profiles independent root), resolved through Rust's
 * batched `ResolveDisplayIdentities` SQLite join when an engine client is
 * active. A read-model revision or a changed profile document reloads in place,
 * keeping the loaded roster on screen until the reload lands.
 */
async function loadLocalDirectoryForRosterNames(input: {
  readonly engineClient: EngineClient | null;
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

async function loadRosterProfileDisplayNames(input: {
  readonly bindings: ReturnType<typeof getRosterProfileBindingsByLocalId>;
  readonly engineClient: EngineClient | null;
  readonly organizationId: string;
  readonly tearleads: ReturnType<typeof useTearleads>;
  readonly userId: string | null;
}): Promise<ReadonlyMap<string, string>> {
  const { bindings, engineClient, organizationId, tearleads, userId } = input;
  if (bindings.size === 0) return NO_NAMES;
  if (engineClient) {
    const resolved = await resolveEngineDisplayIdentities(engineClient, {
      organizationId,
      requesterUserId: userId,
      userIds: [...bindings.values()].map((binding) => binding.userId),
    });
    const names = new Map<string, string>();
    for (const user of resolved.users) {
      if (user.displayName) names.set(user.userId, user.displayName);
    }
    return names;
  }
  return getLocalRosterProfileDisplayNames({
    documents: await tearleads.documents.list({ documentKind: "contact" }),
    profileBindingsByLocalId: bindings,
  });
}

function subscribeRosterProfileDocuments(input: {
  readonly engineClient: EngineClient | null;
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
  readonly engineClient: EngineClient | null;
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
      const bindings = directory
        ? getRosterProfileBindingsByLocalId({
            organizationId,
            users: directory.users,
          })
        : new Map();
      const reload = async () => {
        const current = ++sequence;
        try {
          const names = await loadRosterProfileDisplayNames({
            bindings,
            engineClient,
            organizationId,
            tearleads,
            userId,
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
