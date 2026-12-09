import type {
  ContainerNode,
  OrganizationDirectory,
} from "@tearleads/client-sdk";
import {
  classifyDatabaseFailure,
  retryWhileDatabaseBusy,
} from "@tearleads/client-sdk/sqlite";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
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
  type RosterProfileBinding,
  retainMatchingRosterProfileDisplayNames,
} from "../../../stores/org-manager/rosterProfileDisplayNames";
import { hydrateRosterProfileDocument } from "../../../stores/org-manager/rosterProfileHydration";
import {
  initialRosterProfileHydration,
  type RosterProfileHydrationEvent,
  transitionRosterProfileHydration,
} from "../../../stores/org-manager/rosterProfileHydrationMachine";
import {
  type RosterProfilePullOutcome,
  recordRosterProfilePull,
  selectRosterProfilePulls,
} from "../../../stores/org-manager/rosterProfilePullLedger";
import { EMPTY_PROFILE_DISPLAY_NAMES } from "../display";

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

/** One load's hydration budget, matching Explorer's attribution probe. */
export const MAX_ROSTER_PROFILE_HYDRATIONS_PER_LOAD = 32;

/** How long a pass stopped by a busy refusal waits before it pulls again. */
const ROSTER_PROFILE_BUSY_PAUSE_MS = 1_000;

type RosterProfilePassEnd = Extract<
  RosterProfileHydrationEvent,
  { type: "busy" | "containerMissing" | "finished" }
>;

interface RosterProfileHydrationInput {
  readonly findRosterProfileContainer: () => Promise<ContainerNode | null>;
  readonly organizationId: string;
  readonly subscribeToContainers: (listener: () => void) => () => void;
  readonly tearleads: ReturnType<typeof useTearleads>;
}

/**
 * Pulls, one at a time, any roster profiles this device still holds no row
 * for. Admin devices discover and pull roster profiles in the background via
 * the Roster Profiles container, so this fallback only runs if Org Manager
 * opens before background sync has persisted every profile. Rows persist, so
 * a later load only hydrates what is still missing. Each pulled profile
 * reaches the caller through `documents.subscribe`. A profile that fails to
 * pull is logged and skipped, and later loads try it after the others
 * (`rosterProfilePullLedger`). A profile still refused behind another tab's
 * transaction ends the pass and keeps its place, and the pass resumes there
 * after a pause.
 */
async function hydrateMissingRosterProfiles(
  input: RosterProfileHydrationInput & {
    readonly bindings: ReadonlyArray<RosterProfileBinding>;
    readonly signal: AbortSignal;
  },
): Promise<RosterProfilePassEnd> {
  const container = await input.findRosterProfileContainer();
  if (!container) return { type: "containerMissing" };
  const bindings = selectRosterProfilePulls(
    input.tearleads,
    input.bindings,
    MAX_ROSTER_PROFILE_HYDRATIONS_PER_LOAD,
  );
  for (const [index, binding] of bindings.entries()) {
    if (input.signal.aborted) break;
    const outcome = await pullRosterProfile(input, container.id, binding);
    if (input.signal.aborted) break;
    recordRosterProfilePull(input.tearleads, binding, outcome);
    // Another tab's transaction holds the whole database, so the profiles
    // after this one would wait out the same refusals.
    if (outcome === "busy") {
      return { type: "busy", bindings: bindings.slice(index) };
    }
  }
  return { type: "finished" };
}

/**
 * Pulls one roster profile, again while the SQLite worker refuses it behind
 * another tab's transaction; a pull still refused ends `busy` (#3360).
 */
async function pullRosterProfile(
  input: RosterProfileHydrationInput & { readonly signal: AbortSignal },
  containerId: string,
  binding: RosterProfileBinding,
): Promise<RosterProfilePullOutcome> {
  try {
    const completed = await retryWhileDatabaseBusy(
      () =>
        hydrateRosterProfileDocument({
          containerId,
          documents: input.tearleads.documents,
          organizationId: input.organizationId,
          profileDocumentId: binding.profileDocumentId,
          signal: input.signal,
          userId: binding.userId,
        }),
      { isCurrent: () => !input.signal.aborted },
    );
    return completed ? "completed" : "failed";
  } catch (error) {
    const message = "Failed to hydrate an organization roster profile";
    // A refusal behind another tab's transaction is retried, not reported.
    if (classifyDatabaseFailure(error) === "busy") {
      if (!input.signal.aborted) {
        input.tearleads.log(`${message}: the database is busy in another tab`);
      }
      return "busy";
    }
    if (!input.signal.aborted) input.tearleads.logError(message, error);
    return "failed";
  }
}

/** Runs one load's `RosterProfileHydration` machine and its pulls. */
function startRosterProfileHydration(
  input: RosterProfileHydrationInput & { readonly isOrgAdmin: boolean },
) {
  let state = initialRosterProfileHydration(input.isOrgAdmin);
  const abort = new AbortController();
  let busyPause: ReturnType<typeof setTimeout> | undefined;
  const pull = async (bindings: ReadonlyArray<RosterProfileBinding>) => {
    let passEnd: RosterProfilePassEnd = { type: "finished" };
    try {
      passEnd = await hydrateMissingRosterProfiles({
        ...input,
        bindings,
        signal: abort.signal,
      });
    } catch (error) {
      if (!abort.signal.aborted) {
        input.tearleads.logError(
          "Failed to hydrate organization roster profiles",
          error,
        );
      }
    }
    dispatch(passEnd);
  };
  const dispatch = (event: RosterProfileHydrationEvent) => {
    if (abort.signal.aborted) return;
    const previous = state;
    state = transitionRosterProfileHydration(previous, event);
    if (
      state.status === "running" &&
      (previous.status !== "running" || previous.attempt !== state.attempt)
    ) {
      void pull(state.bindings);
    }
    if (state.status === "waitingBusy" && previous.status !== "waitingBusy") {
      busyPause = setTimeout(
        () => dispatch({ type: "busyPauseEnded" }),
        ROSTER_PROFILE_BUSY_PAUSE_MS,
      );
    }
  };
  const unsubscribe =
    state.status === "disabled"
      ? undefined
      : input.subscribeToContainers(() =>
          dispatch({ type: "containersChanged" }),
        );
  return {
    profilesMissing: (bindings: ReadonlyArray<RosterProfileBinding>) =>
      dispatch({ type: "profilesMissing", bindings }),
    stop: () => {
      abort.abort();
      clearTimeout(busyPause);
      unsubscribe?.();
    },
  };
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
    findRosterProfileContainer: input.findRosterProfileContainer,
    isOrgAdmin: input.isOrgAdmin,
    organizationId: input.scope.organizationId,
    subscribeToContainers: input.subscribeToContainers,
    tearleads: input.tearleads,
  });
  let loadSequence = 0;
  const reload = async () => {
    const sequence = ++loadSequence;
    try {
      const documents = await input.tearleads.documents.list({
        documentKind: "contact",
      });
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
  const unsubscribe = input.tearleads.documents.subscribe((document) => {
    if (document.documentId && profileDocumentIds.has(document.documentId)) {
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
