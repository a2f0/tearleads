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
  type Dispatch,
  type PropsWithChildren,
  type SetStateAction,
  useContext,
  useEffect,
  useMemo,
  useState,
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
import { ACCOUNT_LISTING_RETRY_MS } from "./systemContainerBootstrap";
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
  /** Changes to run again after the account could not say what it holds. */
  readonly contactsRetry: number;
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

  // contactsRetry is a dependency so that a new value makes a new input,
  // which starts a run.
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
    input.contactsRetry,
    input.enabled,
    input.store,
    input.storeReady,
    input.systemContainers,
    input.tearleads,
  ]);
  return { bootstrapInput, contactsContainerId: contactsContainer?.id ?? null };
}

/**
 * A signed-in run that ends without Contacts could not learn what the
 * account holds: its listing failed or did not finish. The tree does not
 * change when that happens, so nothing else reruns the question. This asks
 * again after a pause, for as long as the run keeps ending that way.
 */
function useRetryAccountContacts(
  awaitingAccountContacts: boolean,
  contactsRetry: number,
  setContactsRetry: Dispatch<SetStateAction<number>>,
): void {
  // contactsRetry is a dependency so that each run arms the next pause.
  useEffect(() => {
    if (!awaitingAccountContacts) return;
    const timer = setTimeout(
      () => setContactsRetry(contactsRetry + 1),
      ACCOUNT_LISTING_RETRY_MS,
    );
    return () => clearTimeout(timer);
  }, [awaitingAccountContacts, contactsRetry, setContactsRetry]);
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
  const [contactsRetry, setContactsRetry] = useState(0);
  const { bootstrapInput, contactsContainerId } = useSystemBootstrapInput({
    bootstrapContacts,
    contactsRetry,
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

  useRetryAccountContacts(
    bootstrapInput?.bootstrapContacts === true &&
      appData.auth.isAuthenticated &&
      contactsContainerId === null &&
      contextValue.status === "waiting",
    contactsRetry,
    setContactsRetry,
  );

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
    allowLegacyPersonalContacts,
    awaitingUserEncryptionKeys,
    online,
    snapshotNodes: snapshot.nodes,
  });
  useMigrateLocalLegacyContacts({
    ...scope,
    allowLegacyPersonalContacts,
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
