import type { OrganizationDirectoryAndGroups } from "@tearleads/client-sdk";
import { useEffect, useRef, useState } from "react";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import type { RuntimeSnapshot } from "../../../providers/sdk/TearleadsProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { watchRosterNames } from "../../../stores/org-manager/memberNames";
import { getRosterProfileDocumentBindingKey } from "../../../stores/org-manager/rosterProfileDisplayNames";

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

/** Which profiles a roster binds, and "local" before one was reconciled. */
function getProjectionKey(
  projection: OrganizationDirectoryAndGroups | null | undefined,
  revision: number,
): string {
  if (revision === 0) {
    return "local";
  }
  const directory = projection?.directory;
  if (!directory) {
    return "purged";
  }
  const profileDocuments = directory.users
    .map((user) => {
      const bindingKey = getRosterProfileDocumentBindingKey(user);
      return bindingKey ? `${bindingKey}\0${user.status}` : null;
    })
    .filter((key): key is string => key !== null)
    .sort();
  return JSON.stringify(profileDocuments);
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
  const projectionKey = getProjectionKey(
    input.readModelProjection,
    input.readModelRevision ?? 0,
  );
  const { isAuthenticated, organizationId, userId } = input.appData.auth;
  const domainScope = input.appData.state.domainScope;
  const active =
    input.enabled &&
    isAuthenticated &&
    input.appData.infra.dbStatus === "ready";

  useEffect(() => {
    setState(null);
  }, [active, domainScope, organizationId, userId]);

  // A roster that binds other profiles drops the names at once, so a stale
  // name never shows under a changed binding. One that binds the same
  // profiles, as the reconciled roster does after the local one, keeps them.
  useEffect(() => {
    setState((current) =>
      current?.bindingsKey === projectionKey ? current : null,
    );
  }, [projectionKey]);

  useEffect(() => {
    if (!active || !engineClient || !organizationId || !userId) return;
    const roster =
      projectionKey === "local" ? undefined : projectionRef.current;
    return watchRosterNames(
      { engineClient, organizationId, roster, userId },
      {
        onFailure: (error) =>
          tearleads.logError(
            "Failed to load local explorer attribution roster display names",
            error,
          ),
        onNames: (names, loaded) =>
          setState({
            // The key this roster has once it is the reconciled one.
            bindingsKey: getProjectionKey(loaded, 1),
            domainScope,
            names,
            organizationId,
            requestKey: projectionKey,
            userId,
          }),
      },
    );
  }, [
    active,
    domainScope,
    engineClient,
    organizationId,
    projectionKey,
    tearleads,
    userId,
  ]);

  if (
    !active ||
    !organizationId ||
    !userId ||
    state?.domainScope !== domainScope ||
    state.organizationId !== organizationId ||
    state.userId !== userId ||
    (state.requestKey !== projectionKey && state.bindingsKey !== projectionKey)
  ) {
    return EMPTY_PROFILE_DISPLAY_NAMES;
  }
  return state.names;
}
