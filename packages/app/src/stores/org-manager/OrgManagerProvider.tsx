import type { RosterProfileNames } from "@tearleads/app-domain/stores/org-manager/profileDocuments";
import type {
  ContainerNode,
  EngineSliceParamsMap,
  EngineSliceView,
  OrganizationDirectoryUser,
} from "@tearleads/client-sdk";
import { createEngineOrgManagerActions } from "@tearleads/client-sdk/engine-workflows";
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
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { useDeviceFirstContainerContents } from "../device-first/DeviceFirstProvider";
import {
  ACTIONS_WITHOUT_ENGINE,
  type OrgManagerEngineActions,
} from "./actionsWithoutEngine";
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

type OrgManagerContextValue = OrgManagerBehavior & OrgManagerEngineActions;

export const OrgManagerContext = createContext<OrgManagerContextValue | null>(
  null,
);
const OrgManagerEngineSliceContext =
  createContext<EngineSliceView<"org-manager"> | null>(null);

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
  const engineClient = useIdentityEngineClient();
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl ?? "";
  const actions = useMemo(
    () =>
      engineClient
        ? createEngineOrgManagerActions({
            apiBaseUrl,
            client: engineClient,
            tearleads,
          })
        : ACTIONS_WITHOUT_ENGINE,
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
      engineClient,
      ensureOrganizationMetadataContainer,
      ensureRosterProfileContainer,
      isOperationScopeActive,
      updateProfile: actions.updateProfile,
      updateRosterEntry: actions.updateRosterEntry,
    });

  const value = useMemo<OrgManagerContextValue>(
    () => ({
      ...actions,
      captureOperationScope,
      ensureOrganizationMetadataContainer,
      ensureOrganizationProfileDocument,
      ensureRosterProfileContainer,
      ensureRosterProfileDocument,
      findRosterProfileContainer,
      isOperationScopeActive,
      subscribeToContainers,
    }),
    [
      actions,
      captureOperationScope,
      ensureOrganizationMetadataContainer,
      ensureOrganizationProfileDocument,
      ensureRosterProfileContainer,
      ensureRosterProfileDocument,
      findRosterProfileContainer,
      isOperationScopeActive,
      subscribeToContainers,
    ],
  );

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
