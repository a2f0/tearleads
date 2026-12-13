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
  EngineClient,
  Tearleads,
} from "@tearleads/client-sdk";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useMemo,
} from "react";
import { useDeviceFirstContainerContents } from "../../stores/device-first/DeviceFirstProvider";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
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
import {
  ACCOUNT_LISTING_RETRY_MS,
  accountListingRetryDelayMs,
} from "./systemContainerBootstrap";
import { useProvisionedSystemContainerPull } from "./systemContainerSyncEffects";
import { useUserSystemContainers } from "./UserSystemContainersProvider";
import { isAwaitingUserEncryptionKeys } from "./userEncryptionKeyReadiness";
import {
  type SystemBootstrapContextValue,
  useSystemBootstrapController,
} from "./useSystemBootstrapController";

const SystemBootstrapContext =
  createContext<SystemBootstrapContextValue | null>(null);

/**
 * The hold on a pending folder name has no bound: a folder whose metadata
 * never downloads keeps it. This says so once per hold, where a report of a
 * device without Contacts can find it.
 */
function useLogFolderNameHold(
  awaitingFolderNames: boolean,
  log: (message: string) => void,
): void {
  useEffect(() => {
    if (awaitingFolderNames) {
      log(
        "System bootstrap: waiting for a listed system folder's name before creating Contacts",
      );
    }
  }, [awaitingFolderNames, log]);
}

function useSystemBootstrapInput(input: {
  readonly bootstrapContacts: boolean | null;
  readonly enabled: boolean;
  readonly engineClient: EngineClient | null;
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
  useLogFolderNameHold(awaitingFolderNames, input.tearleads.log);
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
      engineClient: input.engineClient,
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
    input.engineClient,
    input.store,
    input.storeReady,
    input.systemContainers,
    input.tearleads,
  ]);
  return { bootstrapInput, contactsContainerId: contactsContainer?.id ?? null };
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
    engineClient,
    store,
    storeNodes: snapshot.nodes,
    storeReady: snapshot.ready,
    systemContainers,
    tearleads,
  });
  // A run the account could not answer leaves the machine awaiting it; the
  // machine's pause brings the next run. Offline or signed out, the pause
  // waits, and the account is asked at once when it can be reached again.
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

  const awaitingUserEncryptionKeys = isAwaitingUserEncryptionKeys(appData);
  const online = appData.state.online && appData.infra.dbStatus === "ready";

  // What the three passes that keep system folders in step all read.
  const scope = {
    currentOrganizationId: appData.auth.organizationId,
    currentRootContainerId: appData.state.containerId,
    enabled,
    isAuthenticated: appData.auth.isAuthenticated,
    logError: tearleads.logError,
    snapshotReady: snapshot.ready,
    store,
    systemContainers,
  };
  const allowLegacyPersonalContacts = bootstrapContacts === true;
  usePromoteLocalSystemContainers({
    ...scope,
    accountListingRetryMs,
    allowLegacyPersonalContacts,
    awaitingUserEncryptionKeys,
    online,
    snapshotNodes: snapshot.nodes,
  });
  useMigrateLocalLegacyContacts({
    ...scope,
    allowLegacyPersonalContacts,
    engineClient,
    signingFingerprint: appData.crypto.signingFingerprint,
    snapshotNodes: snapshot.nodes,
    tearleads,
  });
  useProvisionedSystemContainerPull({ ...scope, log: tearleads.log, online });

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
