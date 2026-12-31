import {
  canProvisionExplorerSystemContainers,
  findUserSystemContainerNode,
} from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import {
  findUserSystemContainer,
  type UserSystemContainer,
} from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
  EngineClient,
  Tearleads,
} from "@tearleads/client-sdk";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useMemo,
} from "react";
import { useDeviceFirstContainerContents } from "../../stores/device-first/DeviceFirstProvider";
import { useOptionalCryptoAuthenticationInFlight } from "../crypto/CryptoSessionProvider";
import { useEngineDeviceEnrollment } from "../engine/useEngineDeviceEnrollment";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../host/AppHostConfigProvider";
import { useOptionalIdentityTransitionInFlight } from "../identity/IdentityProvider";
import { useTearleads, useTearleadsRuntime } from "../sdk/TearleadsProvider";
import {
  resolveContactsBootstrapPolicy,
  usePrimaryLocalOrganization,
} from "../sdk/usePrimaryLocalOrganization";
import { useTearleadsExternalStoreSnapshot } from "../sdk/useTearleadsSubscription";
import { useFoldSupersededContacts } from "./foldSupersededContacts";
import { usePromoteLocalSystemContainers } from "./promoteLocalSystemContainers";
import {
  createSystemBootstrapTargetKey,
  runSystemBootstrap,
  type SystemBootstrapRunInput,
} from "./systemBootstrapRun";
import {
  ACCOUNT_LISTING_RETRY_MS,
  accountListingRetryDelayMs,
} from "./systemContainerBootstrap";
import { useProvisionedSystemContainerPull } from "./systemContainerSyncEffects";
import { useUserSystemContainers } from "./UserSystemContainersProvider";
import { isAwaitingUserEncryptionKeysForRuntime } from "./userEncryptionKeyReadiness";
import {
  type SystemBootstrapContextValue,
  useSystemBootstrapController,
} from "./useSystemBootstrapController";

const SystemBootstrapContext =
  createContext<SystemBootstrapContextValue | null>(null);

function isAwaitingEnrolledContacts(input: {
  readonly apiBaseUrl: string | null | undefined;
  readonly engineClient: EngineClient | null;
  readonly engineEnrollment: ReturnType<typeof useEngineDeviceEnrollment>;
  readonly runtime: ReturnType<typeof useTearleadsRuntime>;
  readonly systemContainers: ReadonlyArray<UserSystemContainer>;
}): boolean {
  if (isAwaitingUserEncryptionKeysForRuntime(input)) return true;
  if (!input.runtime.auth.isAuthenticated) return false;
  const contacts = findUserSystemContainer(input.systemContainers, "contacts");
  if (contacts?.awaitingEnrolledSlot) return true;
  const enrolledV2 =
    input.engineEnrollment.enrollment?.status === "enrolled" &&
    typeof input.engineEnrollment.enrollment.contactsSystemSlotV2 === "string"
      ? input.engineEnrollment.enrollment.contactsSystemSlotV2
      : null;
  return Boolean(enrolledV2 && contacts && contacts.systemSlot !== enrolledV2);
}

function useSystemBootstrapInput(input: {
  readonly awaitingUserEncryptionKeys: boolean;
  readonly bootstrapContacts: boolean | null;
  readonly enabled: boolean;
  readonly engineClient: EngineClient | null;
  readonly store: ContainerContentsStore;
  readonly storeReady: boolean;
  readonly storeNodes: ReadonlyArray<ContainerNode>;
  readonly systemContainers: ReadonlyArray<UserSystemContainer>;
  readonly tearleads: Tearleads;
  readonly transitionInFlight: boolean;
}): {
  readonly bootstrapInput: SystemBootstrapRunInput | null;
  readonly contactsContainerId: string | null;
} {
  const appData = useTearleadsRuntime();
  const hasIdentity = appData.crypto.signingFingerprint !== null;
  const contactsSystemContainer = findUserSystemContainer(
    input.systemContainers,
    "contacts",
  );
  const hasContactsSystemContainer = contactsSystemContainer !== null;
  const contactsContainer = contactsSystemContainer
    ? findUserSystemContainerNode(
        input.storeNodes,
        contactsSystemContainer,
        appData.auth.organizationId,
        appData.state.documentContainerId,
      )
    : null;
  const canProvisionSystemContainers = canProvisionExplorerSystemContainers({
    isAuthenticated: appData.auth.isAuthenticated,
    nodes: input.storeNodes,
    organizationId: appData.auth.organizationId,
    rootContainerId: appData.state.documentContainerId ?? null,
  });

  const contactsContainerId = contactsContainer?.id ?? null;
  const targetKey = createSystemBootstrapTargetKey({
    appData,
    bootstrapContacts: input.bootstrapContacts === true,
    contactsContainer,
    systemContainers: input.systemContainers,
  });
  const ready =
    input.enabled &&
    !input.transitionInFlight &&
    input.bootstrapContacts !== null &&
    hasIdentity &&
    appData.infra.dbStatus === "ready" &&
    Boolean(appData.state.documentContainerId) &&
    input.storeReady &&
    (!input.bootstrapContacts ||
      (hasContactsSystemContainer && !input.awaitingUserEncryptionKeys)) &&
    input.systemContainers.length > 0 &&
    canProvisionSystemContainers;

  const bootstrapInput = useMemo(() => {
    if (!ready || input.bootstrapContacts === null) return null;
    return {
      appData,
      bootstrapContacts: input.bootstrapContacts,
      containerContentsStore: input.store,
      engineClient: input.engineClient,
      systemContainers: input.systemContainers,
      targetKey,
      tearleads: input.tearleads,
    };
  }, [
    appData,
    input.bootstrapContacts,
    input.engineClient,
    input.store,
    input.systemContainers,
    input.tearleads,
    ready,
    targetKey,
  ]);
  return { bootstrapInput, contactsContainerId };
}

function useSystemContainerSyncPasses(input: {
  readonly accountListingRetryMs: number;
  readonly appData: ReturnType<typeof useTearleadsRuntime>;
  readonly awaitingUserEncryptionKeys: boolean;
  readonly enabled: boolean;
  readonly engineClient: ReturnType<typeof useIdentityEngineClient>;
  readonly snapshot: ReturnType<
    ReturnType<
      typeof useDeviceFirstContainerContents
    >["containerStore"]["getSnapshot"]
  >;
  readonly store: ReturnType<
    typeof useDeviceFirstContainerContents
  >["containerStore"];
  readonly systemContainers: ReturnType<typeof useUserSystemContainers>;
  readonly tearleads: ReturnType<typeof useTearleads>;
}) {
  const { appData, enabled, snapshot, store, systemContainers, tearleads } =
    input;
  const online = appData.state.online && appData.infra.dbStatus === "ready";
  const scope = {
    currentOrganizationId: appData.auth.organizationId,
    currentRootContainerId: appData.state.documentContainerId,
    enabled,
    isAuthenticated: appData.auth.isAuthenticated,
    logError: tearleads.logError,
    snapshotReady: snapshot.ready,
    store,
    systemContainers,
  };
  usePromoteLocalSystemContainers({
    ...scope,
    accountListingRetryMs: input.accountListingRetryMs,
    awaitingUserEncryptionKeys: input.awaitingUserEncryptionKeys,
    online,
    snapshotNodes: snapshot.nodes,
  });
  useFoldSupersededContacts({
    ...scope,
    snapshotNodes: snapshot.nodes,
  });
  useProvisionedSystemContainerPull({ ...scope, log: tearleads.log, online });
}

export function SystemBootstrapProvider({
  accountListingRetryMs = ACCOUNT_LISTING_RETRY_MS,
  children,
  enabled = true,
}: PropsWithChildren<{
  /** The first pause before asking the account again; tests shorten it. */
  readonly accountListingRetryMs?: number | undefined;
  readonly enabled?: boolean | undefined;
}>) {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const hostConfig = useOptionalAppHostConfig();
  const engineEnrollment = useEngineDeviceEnrollment({
    apiBaseUrl: hostConfig?.apiBaseUrl,
    enabled: Boolean(
      engineClient && appData.auth.isAuthenticated && appData.auth.userId,
    ),
    engineClient,
    userId: appData.auth.userId,
  });
  const { containerStore: store } = useDeviceFirstContainerContents();
  const snapshot = useTearleadsExternalStoreSnapshot(store);
  const systemContainers = useUserSystemContainers();
  const primaryLocalOrganization = usePrimaryLocalOrganization({
    defaultOrganizationId: appData.auth.defaultOrganizationId,
    enabled:
      enabled &&
      appData.auth.isAuthenticated &&
      appData.infra.dbStatus === "ready",
  });
  const bootstrapContacts = resolveContactsBootstrapPolicy({
    currentOrganizationId: appData.auth.organizationId,
    isAuthenticated: appData.auth.isAuthenticated,
    primaryLocalOrganization,
  });
  const identityTransitionInFlight = useOptionalIdentityTransitionInFlight();
  const authenticationInFlight = useOptionalCryptoAuthenticationInFlight();
  const awaitingUserEncryptionKeys = isAwaitingEnrolledContacts({
    apiBaseUrl: hostConfig?.apiBaseUrl,
    engineClient,
    engineEnrollment,
    runtime: appData,
    systemContainers,
  });
  const { bootstrapInput, contactsContainerId } = useSystemBootstrapInput({
    awaitingUserEncryptionKeys,
    bootstrapContacts,
    enabled,
    engineClient,
    store,
    storeNodes: snapshot.nodes,
    storeReady: snapshot.ready,
    systemContainers,
    tearleads,
    transitionInFlight: identityTransitionInFlight || authenticationInFlight,
  });
  const accountPauseMs = useCallback(
    (unansweredRuns: number) =>
      accountListingRetryDelayMs(unansweredRuns, accountListingRetryMs),
    [accountListingRetryMs],
  );
  const contextValue = useSystemBootstrapController({
    accountPauseMs,
    accountReachable: appData.auth.isAuthenticated && appData.state.online,
    bootstrapInput,
    contactsContainerId,
    enabled,
    logError: tearleads.logError,
    runBootstrap: runSystemBootstrap,
  });
  useSystemContainerSyncPasses({
    accountListingRetryMs,
    appData,
    awaitingUserEncryptionKeys,
    enabled,
    engineClient,
    snapshot,
    store,
    systemContainers,
    tearleads,
  });

  return (
    <SystemBootstrapContext.Provider value={contextValue}>
      {children}
    </SystemBootstrapContext.Provider>
  );
}

export function useSystemBootstrap(): SystemBootstrapContextValue {
  const context = useContext(SystemBootstrapContext);
  if (!context) {
    throw new Error(
      "useSystemBootstrap must be used within a SystemBootstrapProvider.",
    );
  }

  return context;
}
