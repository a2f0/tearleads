import { captureDocumentsAuthority } from "@tearleads/app-domain/stores/documents/documentsAuthority";
import {
  createOrganizationProfileDocument,
  type RosterProfileNames,
} from "@tearleads/app-domain/stores/org-manager/profileDocuments";
import { ensureRosterProfileForUser } from "@tearleads/app-domain/stores/org-manager/rosterProfile";
import type {
  ContainerNode,
  EngineSliceParamsMap,
  EngineSliceView,
  OrganizationDirectoryUser,
  Organizations,
} from "@tearleads/client-sdk";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { useOptionalEngineHost } from "../../providers/engine/EngineProvider";
import { useOptionalAppHostConfig } from "../../providers/host/AppHostConfigProvider";
import {
  defineFacadeKeys,
  projectBoundFacade,
} from "../../providers/sdk/projectFacade";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { useDeviceFirstContainerContents } from "../device-first/DeviceFirstProvider";
import { createEngineOrgManagerActions } from "./engineOrgManagerActions";
import { useOrganizationProfileContainers } from "./organizationProfileContainers";
import {
  captureOrgManagerOperationScope,
  isOrgManagerOperationScopeActive,
  type OrgManagerOperationScope,
} from "./orgManagerOperationScope";
import { useOrgManagerEngineSlice } from "./useOrgManagerEngineSlice";

interface OrgManagerBehavior {
  captureOperationScope: () => OrgManagerOperationScope | null;
  ensureRosterProfileDocument: (
    user: OrganizationDirectoryUser,
    names?: RosterProfileNames | undefined,
  ) => Promise<OrganizationDirectoryUser | null>;
  ensureOrganizationProfileDocument: (
    profileDocumentId: string | null,
  ) => Promise<string | null>;
  ensureRosterProfileContainer: () => Promise<ContainerNode | null>;
  ensureOrganizationMetadataContainer: () => Promise<ContainerNode | null>;
  /** The Roster Profiles container this device holds; never provisions it. */
  findRosterProfileContainer: () => Promise<ContainerNode | null>;
  isOperationScopeActive: (scope: OrgManagerOperationScope) => boolean;
  /** Calls `listener` whenever this device's container listing changes. */
  subscribeToContainers: (listener: () => void) => () => void;
}

type OrgManagerOrganizationActions = Pick<
  Organizations,
  | "readPendingPolicyMutation"
  | "retryPendingPolicyMutation"
  | "abandonPendingPolicyMutation"
  | "discardUnreadablePolicyMutation"
  | "createGroup"
  | "deleteGroup"
  | "loadDataUsage"
  | "loadDeviceDataUsage"
  | "loadDirectoryAndGroups"
  | "loadDirectoryAndGroupsAfterMutation"
  | "loadGrants"
  | "loadGroupContainers"
  | "loadGroupMembers"
  | "loadGroupPresentationDetails"
  | "loadLocalDataUsage"
  | "loadLocalDirectoryAndGroups"
  | "loadPolicyHistory"
  | "loadUserDetail"
  | "revokeGrant"
  | "setRosterTwoFactorRequired"
  | "updateProfile"
  | "updateRosterEntry"
>;

interface OrgManagerMembershipActions {
  addUserToGroup: (
    groupId: string,
    targetUserId: string,
    expectedGroupName: string,
  ) => ReturnType<Organizations["addUserToGroup"]>;
  removeUserFromGroup: (
    groupId: string,
    removedUserId: string,
    expectedGroupName: string,
  ) => ReturnType<Organizations["removeUserFromGroup"]>;
}

type OrgManagerContextValue = OrgManagerBehavior &
  OrgManagerMembershipActions &
  OrgManagerOrganizationActions;

export const OrgManagerContext = createContext<OrgManagerContextValue | null>(
  null,
);
const OrgManagerEngineSliceContext =
  createContext<EngineSliceView<"org-manager"> | null>(null);

const organizationActionKeys =
  defineFacadeKeys<OrgManagerOrganizationActions>()([
    "readPendingPolicyMutation",
    "retryPendingPolicyMutation",
    "abandonPendingPolicyMutation",
    "discardUnreadablePolicyMutation",
    "createGroup",
    "deleteGroup",
    "loadDataUsage",
    "loadDeviceDataUsage",
    "loadLocalDataUsage",
    "loadDirectoryAndGroups",
    "loadDirectoryAndGroupsAfterMutation",
    "loadLocalDirectoryAndGroups",
    "loadGroupMembers",
    "loadGroupPresentationDetails",
    "loadGroupContainers",
    "loadGrants",
    "loadPolicyHistory",
    "loadUserDetail",
    "setRosterTwoFactorRequired",
    "updateRosterEntry",
    "updateProfile",
    "revokeGrant",
  ]);

export function createOrgManagerContextValue(
  organizations: Organizations,
  behavior: OrgManagerBehavior,
): OrgManagerContextValue {
  return {
    ...projectBoundFacade(organizations, organizationActionKeys),
    addUserToGroup: (groupId, targetUserId, expectedGroupName) =>
      organizations.addUserToGroup({
        groupId,
        targetUserId,
        expectedGroupName,
      }),
    ...behavior,
    removeUserFromGroup: (groupId, removedUserId, expectedGroupName) =>
      organizations.removeUserFromGroup({
        groupId,
        removedUserId,
        expectedGroupName,
      }),
  };
}

function useOrgManagerOperationScope(): Pick<
  OrgManagerBehavior,
  "captureOperationScope" | "isOperationScopeActive"
> {
  const tearleads = useTearleads();
  const runtime = useTearleadsRuntime();
  const scopeGeneration = useMemo(
    () => ({}),
    [
      runtime.auth.isAuthenticated,
      runtime.auth.organizationId,
      runtime.auth.userId,
      runtime.crypto.signingFingerprint,
      runtime.infra.dbStatus,
      runtime.state.containerId,
      runtime.state.domainScope,
    ],
  );
  const committedScopeGenerationRef = useRef(scopeGeneration);
  const overlaidDbStatusRef = useRef(runtime.infra.dbStatus);
  overlaidDbStatusRef.current = runtime.infra.dbStatus;
  const readOverlaidRuntimeInput = useCallback(() => {
    const raw = tearleads.runtime.input();
    const dbStatus = overlaidDbStatusRef.current;
    return raw.infra.dbStatus === dbStatus
      ? raw
      : { ...raw, infra: { ...raw.infra, dbStatus } };
  }, [tearleads]);
  useLayoutEffect(() => {
    committedScopeGenerationRef.current = scopeGeneration;
    return () => {
      if (committedScopeGenerationRef.current === scopeGeneration) {
        committedScopeGenerationRef.current = {};
      }
    };
  }, [scopeGeneration]);
  const captureOperationScope = useCallback(
    () =>
      captureOrgManagerOperationScope(
        readOverlaidRuntimeInput(),
        scopeGeneration,
      ),
    [readOverlaidRuntimeInput, scopeGeneration],
  );
  const isOperationScopeActive = useCallback(
    (scope: OrgManagerOperationScope) =>
      isOrgManagerOperationScopeActive(
        scope,
        readOverlaidRuntimeInput(),
        committedScopeGenerationRef.current,
      ),
    [readOverlaidRuntimeInput],
  );
  return { captureOperationScope, isOperationScopeActive };
}

// The operation scope captured now, or null when none is active.
function activeOperationScope(
  captureOperationScope: OrgManagerBehavior["captureOperationScope"],
  isOperationScopeActive: OrgManagerBehavior["isOperationScopeActive"],
): OrgManagerOperationScope | null {
  const operationScope = captureOperationScope();
  return operationScope && isOperationScopeActive(operationScope)
    ? operationScope
    : null;
}

function useEnsureRosterProfileDocument(
  input: Pick<
    OrgManagerBehavior,
    | "captureOperationScope"
    | "ensureRosterProfileContainer"
    | "isOperationScopeActive"
  >,
): OrgManagerBehavior["ensureRosterProfileDocument"] {
  const tearleads = useTearleads();
  const {
    captureOperationScope,
    ensureRosterProfileContainer,
    isOperationScopeActive,
  } = input;
  return useCallback(
    async (user: OrganizationDirectoryUser, names?: RosterProfileNames) => {
      if (user.profileDocumentId) {
        return user;
      }
      const operationScope = activeOperationScope(
        captureOperationScope,
        isOperationScopeActive,
      );
      if (!operationScope) {
        return null;
      }
      return ensureRosterProfileForUser({
        tearleads,
        user,
        names,
        organizationId: operationScope.organizationId,
        selfUserId: operationScope.userId,
        ensureRosterProfileContainer,
        scopeActive: () => isOperationScopeActive(operationScope),
      });
    },
    [
      captureOperationScope,
      ensureRosterProfileContainer,
      isOperationScopeActive,
      tearleads,
    ],
  );
}

function useEnsureOrganizationProfileDocument(
  input: Pick<
    OrgManagerBehavior,
    | "captureOperationScope"
    | "ensureOrganizationMetadataContainer"
    | "isOperationScopeActive"
  > & {
    readonly updateProfile: Organizations["updateProfile"];
  },
): OrgManagerBehavior["ensureOrganizationProfileDocument"] {
  const tearleads = useTearleads();
  const { documents } = tearleads;
  const {
    captureOperationScope,
    ensureOrganizationMetadataContainer,
    isOperationScopeActive,
    updateProfile,
  } = input;
  return useCallback(
    async (profileDocumentId: string | null) => {
      if (profileDocumentId) {
        return profileDocumentId;
      }
      const operationScope = activeOperationScope(
        captureOperationScope,
        isOperationScopeActive,
      );
      if (!operationScope) {
        return null;
      }

      const ensuredContainer = await ensureOrganizationMetadataContainer();
      if (!ensuredContainer?.id || !isOperationScopeActive(operationScope)) {
        return null;
      }

      const authorityCurrent = captureDocumentsAuthority(tearleads);
      const stillCurrent = () =>
        authorityCurrent() && isOperationScopeActive(operationScope);
      const nextProfileDocumentId = await createOrganizationProfileDocument({
        containerId: ensuredContainer.id,
        documents,
        organizationId: operationScope.organizationId,
        stillCurrent,
      });
      if (!nextProfileDocumentId || !stillCurrent()) {
        return null;
      }

      const updated = await updateProfile(nextProfileDocumentId);
      return updated?.profileDocumentId ?? null;
    },
    [
      captureOperationScope,
      documents,
      ensureOrganizationMetadataContainer,
      isOperationScopeActive,
      tearleads,
      updateProfile,
    ],
  );
}

function OrgManagerEngineSliceProvider({ children }: PropsWithChildren) {
  const runtime = useTearleadsRuntime();
  const orgManagerSliceParams = useMemo<EngineSliceParamsMap["org-manager"]>(
    () => ({
      ...(runtime.auth.organizationId
        ? { organizationId: runtime.auth.organizationId }
        : {}),
      ...(runtime.auth.userId ? { requesterUserId: runtime.auth.userId } : {}),
    }),
    [runtime.auth.organizationId, runtime.auth.userId],
  );
  const engineSlice = useOrgManagerEngineSlice(orgManagerSliceParams);
  return (
    <OrgManagerEngineSliceContext.Provider value={engineSlice}>
      {children}
    </OrgManagerEngineSliceContext.Provider>
  );
}

export function OrgManagerProvider({ children }: PropsWithChildren) {
  const tearleads = useTearleads();
  const { organizations } = tearleads;
  const engineClient = useOptionalEngineHost()?.client ?? null;
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl ?? "";
  const engineActions = useMemo(
    () =>
      engineClient
        ? createEngineOrgManagerActions({
            apiBaseUrl,
            client: engineClient,
            tearleads,
          })
        : null,
    [apiBaseUrl, engineClient, tearleads],
  );
  const { captureOperationScope, isOperationScopeActive } =
    useOrgManagerOperationScope();
  const { containerStore: containerContentsStore } =
    useDeviceFirstContainerContents();
  // DeviceFirstProvider owns the shared store's runtime lifecycle. This
  // provider only invokes its mutations after the authenticated root exists.
  const {
    ensureOrganizationMetadataContainer,
    ensureRosterProfileContainer,
    findRosterProfileContainer,
    subscribeToContainers,
  } = useOrganizationProfileContainers({
    captureOperationScope,
    containerContentsStore,
    isOperationScopeActive,
  });
  const ensureRosterProfileDocument = useEnsureRosterProfileDocument({
    captureOperationScope,
    ensureRosterProfileContainer,
    isOperationScopeActive,
  });
  const updateProfileAction = useCallback<Organizations["updateProfile"]>(
    (profileDocumentId) =>
      engineActions
        ? engineActions.updateProfile(profileDocumentId)
        : organizations.updateProfile(profileDocumentId),
    [engineActions, organizations],
  );
  const ensureOrganizationProfileDocument =
    useEnsureOrganizationProfileDocument({
      captureOperationScope,
      ensureOrganizationMetadataContainer,
      isOperationScopeActive,
      updateProfile: updateProfileAction,
    });

  const value = useMemo<OrgManagerContextValue>(() => {
    const behavior: OrgManagerBehavior = {
      captureOperationScope,
      ensureOrganizationMetadataContainer,
      ensureOrganizationProfileDocument,
      ensureRosterProfileContainer,
      ensureRosterProfileDocument,
      findRosterProfileContainer,
      isOperationScopeActive,
      subscribeToContainers,
    };
    return engineActions
      ? { ...engineActions, ...behavior }
      : createOrgManagerContextValue(organizations, behavior);
  }, [
    captureOperationScope,
    engineActions,
    ensureOrganizationMetadataContainer,
    ensureOrganizationProfileDocument,
    ensureRosterProfileContainer,
    ensureRosterProfileDocument,
    findRosterProfileContainer,
    isOperationScopeActive,
    organizations,
    subscribeToContainers,
  ]);

  return (
    <OrgManagerContext.Provider value={value}>
      <OrgManagerEngineSliceProvider>{children}</OrgManagerEngineSliceProvider>
    </OrgManagerContext.Provider>
  );
}

/**
 * Live SQLite-backed Rust `"org-manager"` ViewModel slice provided by
 * `OrgManagerProvider` on its own isolated context so slice invalidations
 * never fan out to `useOrgManagerActions()` consumers.
 */
export function useOrgManagerEngineSliceState(): EngineSliceView<"org-manager"> | null {
  return useContext(OrgManagerEngineSliceContext);
}

export function useOrgManagerActions(): OrgManagerContextValue {
  const context = useContext(OrgManagerContext);
  if (!context) {
    throw new Error(
      "useOrgManagerActions must be used within an OrgManagerProvider.",
    );
  }

  return context;
}
