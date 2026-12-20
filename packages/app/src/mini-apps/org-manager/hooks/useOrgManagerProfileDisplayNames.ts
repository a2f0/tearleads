import type {
  ContainerNode,
  OrganizationDirectory,
} from "@tearleads/client-sdk";
import { createEngineDocumentList } from "@tearleads/client-sdk/engine-workflows";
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
import {
  getLocalRosterProfileDisplayNames,
  getRosterProfileBindings,
  getRosterProfileBindingsByLocalId,
  getRosterProfileBindingsWithoutLocalRow,
  getRosterProfileDocumentIds,
  retainMatchingRosterProfileDisplayNames,
} from "../../../stores/org-manager/rosterProfileDisplayNames";
import { EMPTY_PROFILE_DISPLAY_NAMES } from "../display";
import {
  MAX_ROSTER_PROFILE_HYDRATIONS_PER_LOAD,
  type RosterProfileHydrationInput,
  startRosterProfileHydration,
} from "./rosterProfileHydrationRunner";

export { MAX_ROSTER_PROFILE_HYDRATIONS_PER_LOAD };

interface OrgManagerProfileDisplayNamesParams {
  appData: ReturnType<typeof useTearleadsRuntime>;
  canLoadAuthenticatedOrgData: boolean;
  directory: OrganizationDirectory | null;
  findRosterProfileContainer: () => Promise<ContainerNode | null>;
  selectedUserIdRef: { current: string | null };
  subscribeToContainers: (listener: () => void) => () => void;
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

function startLocalProfileDisplayNameLoad(
  input: Omit<RosterProfileHydrationInput, "organizationId"> & {
    readonly directory: OrganizationDirectory;
    readonly isOrgAdmin: boolean;
    readonly scope: ProfileDisplayNameScope;
    readonly setState: Dispatch<SetStateAction<ProfileDisplayNameState | null>>;
  },
): (() => void) | undefined {
  const profileBindingsByLocalId = getRosterProfileBindingsByLocalId({
    organizationId: input.scope.organizationId,
    users: input.directory.users,
  });
  if (profileBindingsByLocalId.size === 0) {
    return;
  }
  const profileDocumentIds = getRosterProfileDocumentIds(
    profileBindingsByLocalId,
  );
  let cancelled = false;
  const hydration = startRosterProfileHydration({
    engineClient: input.engineClient,
    findRosterProfileContainer: input.findRosterProfileContainer,
    isOrgAdmin: input.isOrgAdmin,
    organizationId: input.scope.organizationId,
    subscribeToContainers: input.subscribeToContainers,
    tearleads: input.tearleads,
  });
  const contacts = input.engineClient
    ? createEngineDocumentList(input.engineClient, { documentKind: "contact" })
    : null;
  let loadSequence = 0;
  const reload = async () => {
    const sequence = ++loadSequence;
    try {
      const documents = contacts
        ? await contacts
            .read()
            .then((rows) => ({ rows, totalCount: rows.length }))
        : await input.tearleads.documents.list({ documentKind: "contact" });
      const names = getLocalRosterProfileDisplayNames({
        documents,
        profileBindingsByLocalId,
      });
      if (!cancelled && sequence === loadSequence) {
        input.setState({ ...input.scope, names });
        hydration.profilesMissing(
          getRosterProfileBindingsWithoutLocalRow({
            documents,
            profileBindingsByLocalId,
          }),
        );
      }
    } catch (error) {
      if (!cancelled) {
        input.tearleads.logError(
          "Failed to load local organization roster display names",
          error,
        );
      }
    }
  };
  const unsubscribe = input.engineClient
    ? (() => {
        const unsubContacts = input.engineClient.subscribe("contacts", () => {
          void reload();
        });
        const unsubExplorer = input.engineClient.subscribe("explorer", () => {
          void reload();
        });
        return () => {
          unsubContacts();
          unsubExplorer();
        };
      })()
    : input.tearleads.documents.subscribe((document) => {
        if (
          document.documentId &&
          profileDocumentIds.has(document.documentId)
        ) {
          void reload();
        }
      });
  void reload();
  return () => {
    cancelled = true;
    hydration.stop();
    loadSequence += 1;
    unsubscribe();
  };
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
    findRosterProfileContainer,
    selectedUserIdRef,
    subscribeToContainers,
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
  // A promotion or demotion changes who may pull, without changing the roster.
  const isOrgAdmin = directory?.currentUser.isOrgAdmin === true;

  useEffect(() => {
    const activeDirectory = directoryRef.current;
    const activeScope = scopeRef.current;
    if (
      !activeScope ||
      !activeDirectory ||
      activeDirectory.organizationId !== activeScope.organizationId
    ) {
      return;
    }
    return startLocalProfileDisplayNameLoad({
      directory: activeDirectory,
      engineClient,
      findRosterProfileContainer,
      isOrgAdmin,
      scope: activeScope,
      setState,
      subscribeToContainers,
      tearleads,
    });
  }, [
    bindingKey,
    domainScope,
    engineClient,
    findRosterProfileContainer,
    isOrgAdmin,
    organizationId,
    subscribeToContainers,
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
