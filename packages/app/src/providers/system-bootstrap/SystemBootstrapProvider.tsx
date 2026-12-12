import { awaitsRootSystemFolderNames } from "@tearleads/app-domain/stores/contactsSlotVersions";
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
  Tearleads,
} from "@tearleads/client-sdk";
import {
  createContext,
  type PropsWithChildren,
  useContext,
  useMemo,
} from "react";
import { useDeviceFirstContainerContents } from "../../stores/device-first/DeviceFirstProvider";
import { useTearleads, useTearleadsRuntime } from "../sdk/TearleadsProvider";
import {
  resolveContactsBootstrapPolicy,
  usePrimaryLocalOrganization,
} from "../sdk/usePrimaryLocalOrganization";
import { useTearleadsExternalStoreSnapshot } from "../sdk/useTearleadsSubscription";
import { useMigrateLocalLegacyContacts } from "./migrateLocalLegacyContacts";
import { usePromoteLocalSystemContainers } from "./promoteLocalSystemContainers";
import {
  createSystemBootstrapTargetKey,
  runSystemBootstrap,
  type SystemBootstrapRunInput,
} from "./systemBootstrapRun";
import { useProvisionedSystemContainerPull } from "./systemContainerSyncEffects";
import { useUserSystemContainers } from "./UserSystemContainersProvider";
import { isAwaitingUserEncryptionKeys } from "./userEncryptionKeyReadiness";
import {
  type SystemBootstrapContextValue,
  useSystemBootstrapController,
} from "./useSystemBootstrapController";

const SystemBootstrapContext =
  createContext<SystemBootstrapContextValue | null>(null);

function useSystemBootstrapInput(input: {
  readonly bootstrapContacts: boolean | null;
  readonly enabled: boolean;
  readonly store: ContainerContentsStore;
  readonly storeReady: boolean;
  readonly storeNodes: ReadonlyArray<ContainerNode>;
  readonly systemContainers: ReadonlyArray<UserSystemContainer>;
  readonly tearleads: Tearleads;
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
        appData.state.containerId,
        { allowLegacyPersonalContacts: input.bootstrapContacts === true },
      )
    : null;
  // A run that meets a listed folder it cannot name yet creates nothing. Hold
  // the input until the name arrives, so that arrival starts the next run.
  const awaitingFolderNames =
    appData.auth.isAuthenticated &&
    input.bootstrapContacts === true &&
    contactsSystemContainer !== null &&
    contactsContainer === null &&
    awaitsRootSystemFolderNames(
      input.storeNodes,
      contactsSystemContainer,
      appData.auth.organizationId,
      appData.state.containerId,
    );
  const canProvisionSystemContainers = canProvisionExplorerSystemContainers({
    isAuthenticated: appData.auth.isAuthenticated,
    nodes: input.storeNodes,
    organizationId: appData.auth.organizationId,
    rootContainerId: appData.state.containerId,
  });

  const bootstrapInput = useMemo(() => {
    if (
      !input.enabled ||
      input.bootstrapContacts === null ||
      !hasIdentity ||
      appData.infra.dbStatus !== "ready" ||
      !appData.state.containerId ||
      !input.storeReady ||
      (input.bootstrapContacts && !hasContactsSystemContainer) ||
      input.systemContainers.length === 0 ||
      !canProvisionSystemContainers ||
      awaitingFolderNames
    ) {
      return null;
    }

    return {
      appData,
      bootstrapContacts: input.bootstrapContacts,
      containerContentsStore: input.store,
      systemContainers: input.systemContainers,
      targetKey: createSystemBootstrapTargetKey({
        appData,
        bootstrapContacts: input.bootstrapContacts,
        contactsContainer,
        systemContainers: input.systemContainers,
      }),
      tearleads: input.tearleads,
    };
  }, [
    appData,
    awaitingFolderNames,
    canProvisionSystemContainers,
    contactsContainer,
    hasContactsSystemContainer,
    hasIdentity,
    input.bootstrapContacts,
    input.enabled,
    input.store,
    input.storeReady,
    input.systemContainers,
    input.tearleads,
  ]);
  return { bootstrapInput, contactsContainerId: contactsContainer?.id ?? null };
}

export function SystemBootstrapProvider({
  children,
  enabled = true,
}: PropsWithChildren<{ readonly enabled?: boolean | undefined }>) {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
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
  const { bootstrapInput, contactsContainerId } = useSystemBootstrapInput({
    bootstrapContacts,
    enabled,
    store,
    storeNodes: snapshot.nodes,
    storeReady: snapshot.ready,
    systemContainers,
    tearleads,
  });
  const contextValue = useSystemBootstrapController({
    bootstrapInput,
    contactsContainerId,
    enabled,
    logError: tearleads.logError,
    runBootstrap: runSystemBootstrap,
  });

  const awaitingUserEncryptionKeys = isAwaitingUserEncryptionKeys(appData);
  const online = appData.state.online && appData.infra.dbStatus === "ready";

  usePromoteLocalSystemContainers({
    allowLegacyPersonalContacts: bootstrapContacts === true,
    awaitingUserEncryptionKeys,
    currentOrganizationId: appData.auth.organizationId,
    currentRootContainerId: appData.state.containerId,
    enabled,
    isAuthenticated: appData.auth.isAuthenticated,
    logError: tearleads.logError,
    online,
    snapshotNodes: snapshot.nodes,
    snapshotReady: snapshot.ready,
    store,
    systemContainers,
  });
  useMigrateLocalLegacyContacts({
    allowLegacyPersonalContacts: bootstrapContacts === true,
    currentOrganizationId: appData.auth.organizationId,
    currentRootContainerId: appData.state.containerId,
    enabled,
    isAuthenticated: appData.auth.isAuthenticated,
    logError: tearleads.logError,
    signingFingerprint: appData.crypto.signingFingerprint,
    snapshotNodes: snapshot.nodes,
    snapshotReady: snapshot.ready,
    store,
    systemContainers,
    tearleads,
  });
  useProvisionedSystemContainerPull({
    currentOrganizationId: appData.auth.organizationId,
    currentRootContainerId: appData.state.containerId,
    enabled,
    isAuthenticated: appData.auth.isAuthenticated,
    log: tearleads.log,
    logError: tearleads.logError,
    online,
    snapshotReady: snapshot.ready,
    store,
    systemContainers,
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
