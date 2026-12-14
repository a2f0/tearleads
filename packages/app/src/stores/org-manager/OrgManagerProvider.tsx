import type { RosterProfileNames } from "@tearleads/app-domain/stores/org-manager/profileDocuments";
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
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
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
import {
  createEngineOrgManagerActions,
  type OrgManagerOrganizationActions,
} from "./engineOrgManagerActions";
import { useOrganizationProfileContainers } from "./organizationProfileContainers";
import {
  captureOrgManagerOperationScope,
  isOrgManagerOperationScopeActive,
  type OrgManagerOperationScope,
} from "./orgManagerOperationScope";
import { useOrgManagerEngineSlice } from "./useOrgManagerEngineSlice";
import { useOrgManagerProfileDocuments } from "./useOrgManagerProfileDocuments";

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
  const engineClient = useIdentityEngineClient();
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
  const { ensureOrganizationProfileDocument, ensureRosterProfileDocument } =
    useOrgManagerProfileDocuments({
      apiBaseUrl,
      captureOperationScope,
      engineActions,
      engineClient,
      ensureOrganizationMetadataContainer,
      ensureRosterProfileContainer,
      isOperationScopeActive,
      organizations,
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
