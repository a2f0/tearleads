import type {
  EngineClient,
  OrganizationDirectoryAndGroups,
} from "@tearleads/client-sdk";
import {
  projectEngineDirectoryAndGroups,
  resolveEngineDisplayIdentities,
} from "@tearleads/client-sdk/engine-workflows";
import { useEffect, useRef, useState } from "react";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import type { RuntimeSnapshot } from "../../../providers/sdk/TearleadsProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { getRosterProfileDocumentIds } from "../../../stores/org-manager/rosterProfileDisplayNames";
import {
  getExplorerAttributionProfileBindingsByLocalId,
  getExplorerAttributionProfileDisplayNames,
  getExplorerAttributionProjectionKey,
  loadExplorerAttributionDirectoryAndGroups,
} from "./explorerAttributionReadModel";

type TearleadsRuntime = ReturnType<typeof useTearleads>;

const EMPTY_PROFILE_DISPLAY_NAMES: ReadonlyMap<string, string> = new Map();

interface ProfileDisplayNameState {
  /**
   * The projection key of the roster the names were read for. A load from the
   * local roster has the key "local" but records its roster's own key here, so
   * the reconciled roster that follows keeps the names when it binds the same
   * profiles, rather than dropping every writer to a key id until it reloads.
   */
  readonly bindingsKey: string;
  readonly domainScope: RuntimeSnapshot["state"]["domainScope"];
  readonly names: ReadonlyMap<string, string>;
  readonly organizationId: string;
  /** The projection key the load was started for. */
  readonly requestKey: string;
  readonly userId: string;
}

async function loadLocalProfileDisplayNames(input: {
  documents: TearleadsRuntime["documents"];
  engineClient: EngineClient | null;
  organizationId: string;
  profileBindingsByLocalId: ReturnType<
    typeof getExplorerAttributionProfileBindingsByLocalId
  >;
  userId: string;
}): Promise<ReadonlyMap<string, string>> {
  if (input.engineClient) {
    const resolved = await resolveEngineDisplayIdentities(input.engineClient, {
      organizationId: input.organizationId,
      requesterUserId: input.userId,
      userIds: [...input.profileBindingsByLocalId.values()].map(
        (binding) => binding.userId,
      ),
    });
    const names = new Map<string, string>();
    for (const user of resolved.users) {
      if (user.displayName) names.set(user.userId, user.displayName);
    }
    return names;
  }
  const documents = await input.documents.list({ documentKind: "contact" });
  return getExplorerAttributionProfileDisplayNames({
    documents,
    profileBindingsByLocalId: input.profileBindingsByLocalId,
  });
}

async function resolveAttributionDirectory(input: {
  readonly directoryAndGroups?:
    | OrganizationDirectoryAndGroups
    | null
    | undefined;
  readonly engineClient: EngineClient | null;
  readonly organizationId: string;
  readonly tearleads: TearleadsRuntime;
  readonly userId: string;
}): Promise<OrganizationDirectoryAndGroups | null> {
  if (input.directoryAndGroups !== undefined) {
    return input.directoryAndGroups;
  }
  if (input.engineClient) {
    const res = await input.engineClient.dispatch({
      method: "getOrgReadModel",
      organizationId: input.organizationId,
      requesterUserId: input.userId,
    });
    return res.kind === "orgReadModel"
      ? projectEngineDirectoryAndGroups(res.readModel, input.userId)
      : null;
  }
  return loadExplorerAttributionDirectoryAndGroups(
    input.tearleads.organizations,
    input.directoryAndGroups,
  );
}

function startProfileDisplayNameLoad(input: {
  directoryAndGroups?: OrganizationDirectoryAndGroups | null | undefined;
  engineClient: EngineClient | null;
  organizationId: string;
  setNames: (names: ReadonlyMap<string, string>, bindingsKey: string) => void;
  tearleads: TearleadsRuntime;
  userId: string;
}): () => void {
  let cancelled = false;
  let loadSequence = 0;
  let unsubscribe: () => void = () => undefined;
  const reportFailure = (error: unknown) => {
    if (!cancelled) {
      input.tearleads.logError(
        "Failed to load local explorer attribution roster display names",
        error,
      );
    }
  };

  void resolveAttributionDirectory(input)
    .then((directoryAndGroups) => {
      if (cancelled || !directoryAndGroups) {
        return;
      }
      const profileBindingsByLocalId =
        getExplorerAttributionProfileBindingsByLocalId({
          directoryAndGroups,
          organizationId: input.organizationId,
        });
      if (profileBindingsByLocalId.size === 0) {
        return;
      }
      const profileDocumentIds = getRosterProfileDocumentIds(
        profileBindingsByLocalId,
      );
      // The key this roster has once it is the reconciled one.
      const bindingsKey = getExplorerAttributionProjectionKey({
        projection: directoryAndGroups,
        revision: 1,
      });

      const reload = async () => {
        const sequence = ++loadSequence;
        try {
          const next = await loadLocalProfileDisplayNames({
            documents: input.tearleads.documents,
            engineClient: input.engineClient,
            organizationId: input.organizationId,
            profileBindingsByLocalId,
            userId: input.userId,
          });
          if (!cancelled && sequence === loadSequence) {
            input.setNames(next, bindingsKey);
          }
        } catch (error) {
          reportFailure(error);
        }
      };
      unsubscribe = input.engineClient
        ? input.engineClient.subscribe("contacts", () => {
            void reload();
          })
        : input.tearleads.documents.subscribe((document) => {
            if (
              document.documentId &&
              profileDocumentIds.has(document.documentId)
            ) {
              void reload();
            }
          });
      void reload();
    })
    .catch(reportFailure);

  return () => {
    cancelled = true;
    loadSequence += 1;
    unsubscribe();
  };
}

export function useExplorerAttributionProfileDisplayNames(input: {
  readonly appData: RuntimeSnapshot;
  readonly enabled: boolean;
  readonly readModelProjection?:
    | OrganizationDirectoryAndGroups
    | null
    | undefined;
  readonly readModelRevision?: number | undefined;
}) {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const [state, setState] = useState<ProfileDisplayNameState | null>(null);
  const projectionRef = useRef<OrganizationDirectoryAndGroups | null>(null);
  projectionRef.current = input.readModelProjection ?? null;
  const projectionKey = getExplorerAttributionProjectionKey({
    projection: input.readModelProjection,
    revision: input.readModelRevision ?? 0,
  });
  const { isAuthenticated, organizationId, userId } = input.appData.auth;
  const dbStatus = input.appData.infra.dbStatus;
  const domainScope = input.appData.state.domainScope;

  useEffect(() => {
    setState(null);
  }, [
    dbStatus,
    domainScope,
    input.enabled,
    isAuthenticated,
    organizationId,
    userId,
  ]);

  // A roster that binds other profiles drops the names at once, so a stale
  // name never shows under a changed binding. One that binds the same
  // profiles, as the reconciled roster does after the local one, keeps them.
  useEffect(() => {
    setState((current) =>
      current?.bindingsKey === projectionKey ? current : null,
    );
  }, [projectionKey]);

  useEffect(() => {
    if (
      !input.enabled ||
      !isAuthenticated ||
      !organizationId ||
      !userId ||
      dbStatus !== "ready"
    ) {
      return;
    }
    return startProfileDisplayNameLoad({
      directoryAndGroups:
        projectionKey === "local" ? undefined : projectionRef.current,
      engineClient,
      organizationId,
      setNames: (names, bindingsKey) => {
        setState({
          bindingsKey,
          domainScope,
          names,
          organizationId,
          requestKey: projectionKey,
          userId,
        });
      },
      tearleads,
      userId,
    });
  }, [
    dbStatus,
    domainScope,
    engineClient,
    input.enabled,
    isAuthenticated,
    organizationId,
    projectionKey,
    tearleads,
    userId,
  ]);

  if (
    !input.enabled ||
    !isAuthenticated ||
    !organizationId ||
    !userId ||
    dbStatus !== "ready" ||
    state?.domainScope !== domainScope ||
    state.organizationId !== organizationId ||
    state.userId !== userId ||
    (state.requestKey !== projectionKey && state.bindingsKey !== projectionKey)
  ) {
    return EMPTY_PROFILE_DISPLAY_NAMES;
  }
  return state.names;
}
