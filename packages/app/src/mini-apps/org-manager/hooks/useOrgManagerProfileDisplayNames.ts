import type {
  EngineClient,
  OrganizationDirectory,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import type {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { watchMemberNames } from "../../../stores/org-manager/memberNames";
import {
  getRosterProfileBindings,
  retainMatchingRosterProfileDisplayNames,
} from "../../../stores/org-manager/rosterProfileDisplayNames";
import { EMPTY_PROFILE_DISPLAY_NAMES } from "../display";

interface OrgManagerProfileDisplayNamesParams {
  appData: ReturnType<typeof useTearleadsRuntime>;
  canLoadAuthenticatedOrgData: boolean;
  directory: OrganizationDirectory | null;
  selectedUserIdRef: { current: string | null };
  tearleads: ReturnType<typeof useTearleads>;
}

interface ProfileDisplayNameScope {
  readonly bindingKey: string;
  readonly bindingsByUserId: ReadonlyMap<string, string>;
  readonly domainScope: ReturnType<
    typeof useTearleadsRuntime
  >["state"]["domainScope"];
  readonly organizationId: string;
  readonly userId: string;
}

interface ProfileDisplayNameState extends ProfileDisplayNameScope {
  readonly names: ReadonlyMap<string, string>;
}

function matchesSessionScope(
  state: ProfileDisplayNameState | null,
  input: Pick<
    ProfileDisplayNameScope,
    "domainScope" | "organizationId" | "userId"
  >,
): state is ProfileDisplayNameState {
  return (
    state !== null &&
    state.domainScope === input.domainScope &&
    state.organizationId === input.organizationId &&
    state.userId === input.userId
  );
}

function retainMatchingDisplayNames(
  state: ProfileDisplayNameState | null,
  scope: ProfileDisplayNameScope,
): ReadonlyMap<string, string> {
  if (!matchesSessionScope(state, scope)) {
    return EMPTY_PROFILE_DISPLAY_NAMES;
  }
  return retainMatchingRosterProfileDisplayNames({
    currentBindingKey: scope.bindingKey,
    currentBindingsByUserId: scope.bindingsByUserId,
    empty: EMPTY_PROFILE_DISPLAY_NAMES,
    previousBindingKey: state.bindingKey,
    previousBindingsByUserId: state.bindingsByUserId,
    previousNames: state.names,
  });
}

/**
 * Shows the members' names and keeps them current. If another member has a
 * profile but no name here yet, the engine syncs once without waiting for its
 * next turn. A profile that arrives changes a contact, which reads the names
 * again.
 */
function startProfileDisplayNames(input: {
  readonly directory: OrganizationDirectory;
  readonly engineClient: EngineClient;
  readonly logFailure: (error: unknown) => void;
  readonly scope: ProfileDisplayNameScope;
  readonly setState: Dispatch<SetStateAction<ProfileDisplayNameState | null>>;
}): () => void {
  const { engineClient, scope } = input;
  const { users } = input.directory;
  let askedToSync = false;
  return watchMemberNames(
    {
      engineClient,
      organizationId: scope.organizationId,
      userId: scope.userId,
    },
    {
      onFailure: input.logFailure,
      onNames: (names) => {
        input.setState({ ...scope, names });
        const isUnnamed = users.some(
          ({ profileDocumentId, userId }) =>
            profileDocumentId && userId !== scope.userId && !names.has(userId),
        );
        if (!isUnnamed || askedToSync) return;
        askedToSync = true;
        engineClient.dispatch({ method: "syncNow" }).catch(() => undefined);
      },
      users,
    },
  );
}

function updateSelectedProfileDisplayName(input: {
  readonly current: ProfileDisplayNameState | null;
  readonly displayName: string | null;
  readonly scope: ProfileDisplayNameScope;
  readonly selectedUserId: string;
}): ProfileDisplayNameState {
  const names = new Map(retainMatchingDisplayNames(input.current, input.scope));
  const displayName = input.displayName?.trim() ?? "";
  if (displayName.length > 0) {
    names.set(input.selectedUserId, displayName);
  } else {
    names.delete(input.selectedUserId);
  }
  return { ...input.scope, names };
}

function useSelectedProfileDisplayNameSetter(input: {
  readonly scope: ProfileDisplayNameScope | null;
  readonly selectedUserIdRef: { current: string | null };
  readonly setState: Dispatch<SetStateAction<ProfileDisplayNameState | null>>;
}) {
  return useCallback(
    (displayName: string | null) => {
      const selectedUserId = input.selectedUserIdRef.current;
      if (!input.scope || !selectedUserId) {
        return;
      }
      const scope = input.scope;
      input.setState((current) =>
        updateSelectedProfileDisplayName({
          current,
          displayName,
          scope,
          selectedUserId,
        }),
      );
    },
    [input.scope, input.selectedUserIdRef, input.setState],
  );
}

function useProfileDisplayNameScope(input: {
  readonly appData: ReturnType<typeof useTearleadsRuntime>;
  readonly canLoadAuthenticatedOrgData: boolean;
  readonly directory: OrganizationDirectory | null;
}): ProfileDisplayNameScope | null {
  const organizationId = input.appData.auth.organizationId;
  const userId = input.appData.auth.userId;
  const domainScope = input.appData.state.domainScope;
  const computedBindings = useMemo(
    () => getRosterProfileBindings(input.directory, organizationId),
    [input.directory, organizationId],
  );
  // Keep bindingsByUserId referentially stable while bindingKey is unchanged so
  // directory refreshes without profile-binding edits do not churn callbacks.
  const stableBindingsRef = useRef(computedBindings);
  if (stableBindingsRef.current.bindingKey !== computedBindings.bindingKey) {
    stableBindingsRef.current = computedBindings;
  }
  const { bindingKey, bindingsByUserId } = stableBindingsRef.current;
  const canRead = Boolean(
    input.canLoadAuthenticatedOrgData &&
      input.appData.auth.isAuthenticated &&
      input.appData.infra.dbStatus === "ready" &&
      organizationId &&
      userId &&
      bindingKey !== "purged",
  );
  return useMemo(
    () =>
      canRead && organizationId && userId
        ? { bindingKey, bindingsByUserId, domainScope, organizationId, userId }
        : null,
    [
      bindingKey,
      bindingsByUserId,
      canRead,
      domainScope,
      organizationId,
      userId,
    ],
  );
}

export function useOrgManagerProfileDisplayNames(
  params: OrgManagerProfileDisplayNamesParams,
) {
  const {
    appData,
    canLoadAuthenticatedOrgData,
    directory,
    selectedUserIdRef,
    tearleads,
  } = params;
  const engineClient = useIdentityEngineClient();
  const [state, setState] = useState<ProfileDisplayNameState | null>(null);
  const directoryRef = useRef(directory);
  directoryRef.current = directory;
  const scope = useProfileDisplayNameScope({
    appData,
    canLoadAuthenticatedOrgData,
    directory,
  });
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const bindingKey = scope?.bindingKey ?? "purged";
  const domainScope = scope?.domainScope;
  const organizationId = scope?.organizationId;
  const userId = scope?.userId;

  useEffect(() => {
    const activeDirectory = directoryRef.current;
    const activeScope = scopeRef.current;
    if (
      !engineClient ||
      !activeScope ||
      !activeDirectory ||
      activeDirectory.organizationId !== activeScope.organizationId
    ) {
      return;
    }
    return startProfileDisplayNames({
      directory: activeDirectory,
      engineClient,
      logFailure: (error) =>
        tearleads.logError(
          "Failed to load local organization roster display names",
          error,
        ),
      scope: activeScope,
      setState,
    });
  }, [
    bindingKey,
    domainScope,
    engineClient,
    organizationId,
    tearleads,
    userId,
  ]);

  const setSelectedProfileDisplayName = useSelectedProfileDisplayNameSetter({
    scope,
    selectedUserIdRef,
    setState,
  });

  const profileDisplayNamesByUserId = useMemo(
    () =>
      scope
        ? retainMatchingDisplayNames(state, scope)
        : EMPTY_PROFILE_DISPLAY_NAMES,
    [scope, state],
  );

  return { profileDisplayNamesByUserId, setSelectedProfileDisplayName };
}
