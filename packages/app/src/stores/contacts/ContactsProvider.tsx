import {
  getExplorerSystemContainerId,
  resolveActiveUserSystemContainerSlot,
} from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import {
  CONTACTS_CONTAINER_ICON,
  CONTACTS_CONTAINER_NAME,
  findUserSystemContainer,
} from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
  DocumentSummary,
  EngineSliceParamsMap,
  EngineSliceView,
} from "@tearleads/client-sdk";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useMemo,
} from "react";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import {
  defineFacadeKeys,
  projectFacade,
} from "../../providers/sdk/projectFacade";
import {
  type RuntimeSnapshot,
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import {
  resolveContactsBootstrapPolicy,
  usePrimaryLocalOrganization,
} from "../../providers/sdk/usePrimaryLocalOrganization";
import { useRuntimeScopedMemo } from "../../providers/sdk/useRuntimeScopedMemo";
import { useTearleadsExternalStoreSnapshot } from "../../providers/sdk/useTearleadsSubscription";
import { useUserSystemContainers } from "../../providers/system-bootstrap/UserSystemContainersProvider";
import { isAwaitingUserEncryptionKeys } from "../../providers/system-bootstrap/userEncryptionKeyReadiness";
import { useDeviceFirstContainerContents } from "../device-first/DeviceFirstProvider";
import {
  type DeleteToTrashTarget,
  ensureTrashSystemContainer,
  resolveDeleteToTrashTarget,
} from "../systemContainerTrash";
import type { ContactsStore } from "./contactStore";
import {
  resolveContactsProjectionRootContainerId,
  useContactsSlotHeldWhileDeriving,
} from "./contactsSystemSlot";
import type { ContactsContextValue } from "./types";
import {
  mapEngineContactsToEntries,
  useContactsEngineSlice,
} from "./useContactsEngineSlice";
import { useContactsStoreForContainer } from "./useContactsStoreForContainer";

interface ContactsProviderContextValue {
  canWrite: boolean;
  engineBacked?: boolean | undefined;
  engineSlice?: EngineSliceView<"contacts"> | null | undefined;
  store: ContactsStore;
}

export const ContactsContext =
  createContext<ContactsProviderContextValue | null>(null);

type ContactsContextStoreFacade = Pick<
  ContactsStore,
  Extract<keyof ContactsStore, keyof ContactsContextValue>
>;

const contactsContextStoreKeys = defineFacadeKeys<ContactsContextStoreFacade>()(
  [
    "addContactAddress",
    "removeContactAddress",
    "updateContactAddress",
    "createContact",
    "importVerifiedUser",
    "removeContact",
    "getContactDocumentStore",
    "updateContact",
  ],
);

function resolveContactsContainer(input: {
  nodes: ReadonlyArray<
    Pick<
      ContainerNode,
      | "effectiveAccessLevel"
      | "id"
      | "organizationId"
      | "parentId"
      | "syncState"
      | "systemSlot"
    >
  >;
  organizationId: string | null | undefined;
  rootContainerId: string | null | undefined;
  systemSlot: Parameters<typeof getExplorerSystemContainerId>[1];
}): {
  canWrite: boolean;
  id: string | null;
  organizationId: string | null;
  rootContainerId: string | null;
  syncStatus: ContainerNode["syncState"]["status"] | null;
} {
  const id = getExplorerSystemContainerId(
    input.nodes,
    input.systemSlot,
    input.organizationId,
    input.rootContainerId,
  );
  const container = id
    ? (input.nodes.find((node) => node.id === id) ?? null)
    : null;
  return {
    canWrite: Boolean(container && container.effectiveAccessLevel !== "read"),
    id,
    organizationId: input.organizationId ?? null,
    rootContainerId: input.rootContainerId ?? null,
    syncStatus: container?.syncState.status ?? null,
  };
}

function useContactsOrganizationPolicy(input: { appData: RuntimeSnapshot }) {
  const primaryLocalOrganization = usePrimaryLocalOrganization({
    defaultOrganizationId: input.appData.auth.defaultOrganizationId,
    enabled:
      input.appData.auth.isAuthenticated &&
      input.appData.infra.dbStatus === "ready",
  });
  return (
    resolveContactsBootstrapPolicy({
      currentOrganizationId: input.appData.auth.organizationId,
      isAuthenticated: input.appData.auth.isAuthenticated,
      primaryLocalOrganization,
    }) === true
  );
}

function useContactsSystemContainerResolution(input: {
  appData: RuntimeSnapshot;
  nodes: Parameters<typeof resolveContactsContainer>[0]["nodes"];
}) {
  const { appData, nodes } = input;
  const systemContainers = useUserSystemContainers();
  const contactsSystemContainer = findUserSystemContainer(
    systemContainers,
    "contacts",
  );
  const contactsSystemSlot = resolveActiveUserSystemContainerSlot(
    nodes,
    contactsSystemContainer,
    appData.auth.isAuthenticated
      ? (appData.auth.defaultOrganizationId ?? null)
      : appData.auth.organizationId,
    appData.state.containerId,
    { allowLegacyPersonalContacts: true },
  );
  // Shown by the held slot; created and uploaded by `contactsSystemSlot` only.
  const shownContactsSystemSlot = useContactsSlotHeldWhileDeriving({
    deriving: contactsSystemContainer === null,
    identity: appData.crypto.signingFingerprint,
    systemSlot: contactsSystemSlot,
  });
  const contactsContainer = useMemo(() => {
    // Contacts is a personal system container. Activating a custom org changes
    // the tree runtime, but the Contacts projection must stay on the
    // authoritative default org.
    const organizationId = appData.auth.isAuthenticated
      ? (appData.auth.defaultOrganizationId ?? null)
      : appData.auth.organizationId;
    if (appData.auth.isAuthenticated && !organizationId) {
      return {
        canWrite: false,
        id: null,
        organizationId: null,
        rootContainerId: null,
        syncStatus: null,
      };
    }

    const rootContainerId = appData.auth.isAuthenticated
      ? resolveContactsProjectionRootContainerId({
          activeOrganizationId: appData.auth.organizationId,
          activeRootContainerId: appData.state.containerId,
          nodes,
          projectionOrganizationId: organizationId,
        })
      : appData.state.containerId;

    return resolveContactsContainer({
      nodes,
      organizationId,
      rootContainerId,
      systemSlot: shownContactsSystemSlot,
    });
  }, [
    appData.auth.isAuthenticated,
    appData.auth.defaultOrganizationId,
    appData.auth.organizationId,
    appData.state.containerId,
    shownContactsSystemSlot,
    nodes,
  ]);

  const trashSystemSlot = contactsContainer.organizationId
    ? deriveOrganizationTrashSystemSlot(contactsContainer.organizationId)
    : (findUserSystemContainer(systemContainers, "trash")?.systemSlot ?? null);
  const isLocalOnlyLegacyContactsSlot = Boolean(
    contactsContainer.syncStatus === "local-only" &&
      contactsSystemContainer &&
      contactsSystemSlot &&
      contactsSystemSlot !== contactsSystemContainer.systemSlot,
  );
  return {
    contactsContainer,
    contactsSystemSlot,
    isLocalOnlyLegacyContactsSlot,
    trashSystemSlot,
  };
}

// Builds the per-contact Trash resolver the store uses on removal. Contacts stays
// projected onto the personal org when a custom org is active, so Trash resolution
// must use that same logical org. Lazy creation is safe only when the personal root
// is also the active runtime root: ensureSystemContainer is active-root scoped.
// Nodes are read at call time so a just-created Trash is visible.
function useContactsTrashResolver(input: {
  activeRootContainerId: string | null;
  containerContentsStore: ContainerContentsStore;
  contactsOrganizationId: string | null;
  contactsRootContainerId: string | null;
  trashSystemSlot: ContainerSystemSlot | null;
}): (document: DocumentSummary) => Promise<DeleteToTrashTarget> {
  const {
    activeRootContainerId,
    containerContentsStore,
    contactsOrganizationId,
    contactsRootContainerId,
    trashSystemSlot,
  } = input;
  const ensureOwnTrashContainer = useCallback(() => {
    if (
      !contactsRootContainerId ||
      activeRootContainerId !== contactsRootContainerId
    ) {
      // ensureSystemContainer would target the active custom root. Fail closed
      // until personal Trash is visible or the personal root becomes active;
      // the resolver reports this as an unavailable Trash.
      return Promise.resolve(null);
    }

    return ensureTrashSystemContainer(containerContentsStore, trashSystemSlot);
  }, [
    activeRootContainerId,
    contactsRootContainerId,
    containerContentsStore,
    trashSystemSlot,
  ]);
  return useCallback(
    (document: DocumentSummary) =>
      resolveDeleteToTrashTarget({
        containerId: document.containerId,
        currentOrganizationId: contactsOrganizationId,
        ensureOwnTrashContainer,
        nodes: containerContentsStore.getSnapshot().nodes,
        trashSystemSlot,
      }),
    [
      containerContentsStore,
      contactsOrganizationId,
      ensureOwnTrashContainer,
      trashSystemSlot,
    ],
  );
}

function useContactsSystemContainerBootstrap(input: {
  canBootstrap: boolean;
  contactsSystemSlot: ContainerSystemSlot | null;
  hasRootContainerId: boolean;
  isAuthenticated: boolean;
  logError: (message: string | Error, cause?: unknown) => void;
  ready: boolean;
  store: ContainerContentsStore;
}) {
  const {
    canBootstrap,
    contactsSystemSlot,
    hasRootContainerId,
    isAuthenticated,
    logError,
    ready,
    store,
  } = input;
  useEffect(() => {
    if (
      !hasRootContainerId ||
      !isAuthenticated ||
      !canBootstrap ||
      !ready ||
      !contactsSystemSlot
    ) {
      return;
    }

    let cancelled = false;
    // Parent effects publish the authenticated store runtime after child
    // effects. Queue the write afterward so that publication cannot invalidate
    // the bootstrap's captured runtime before it starts.
    void Promise.resolve()
      .then(() => {
        if (cancelled) return;
        return store.ensureSystemContainer(
          contactsSystemSlot,
          CONTACTS_CONTAINER_NAME,
          {
            icon: CONTACTS_CONTAINER_ICON,
            deferRemoteBootstrap: true,
            skipAdvancedManagedRoot: true,
          },
        );
      })
      .catch((error: unknown) => {
        logError("Failed to queue contacts system container", error);
      });
    return () => {
      cancelled = true;
    };
  }, [
    canBootstrap,
    contactsSystemSlot,
    hasRootContainerId,
    isAuthenticated,
    logError,
    ready,
    store,
  ]);
}

export function ContactsProvider({ children }: PropsWithChildren) {
  const tearleads = useTearleads();
  const appData = useTearleadsRuntime();
  const engineClient = useIdentityEngineClient();
  const containerContentsRuntime = useRuntimeScopedMemo(
    () => tearleads.containerContents.workflowRuntime(),
    [tearleads],
  );
  const { containerStore: containerContentsStore } =
    useDeviceFirstContainerContents();
  const hasRootContainerId = Boolean(
    containerContentsRuntime.state.containerId,
  );
  const containerContentsSnapshot = useTearleadsExternalStoreSnapshot(
    containerContentsStore,
  );
  const canBootstrapContactsContainer = useContactsOrganizationPolicy({
    appData,
  });
  const {
    contactsContainer,
    contactsSystemSlot,
    isLocalOnlyLegacyContactsSlot,
    trashSystemSlot,
  } = useContactsSystemContainerResolution({
    appData,
    nodes: containerContentsSnapshot.nodes,
  });
  const awaitingUserEncryptionKeys = isAwaitingUserEncryptionKeys(appData);
  // Contacts stays projected on the default org while a custom org is active,
  // so the org equality keeps bootstrap from creating another Contacts folder
  // under the custom root. Wait for user encryption keys and leave local-only
  // legacy slots to SystemBootstrapProvider's remote-checked promotion pass.
  const canBootstrapActiveContactsContainer = Boolean(
    canBootstrapContactsContainer &&
      !awaitingUserEncryptionKeys &&
      !isLocalOnlyLegacyContactsSlot &&
      (!appData.auth.isAuthenticated ||
        contactsContainer.organizationId === appData.auth.organizationId),
  );
  const resolveTrashContainerForDocument = useContactsTrashResolver({
    activeRootContainerId: containerContentsRuntime.state.containerId,
    containerContentsStore,
    contactsOrganizationId: contactsContainer.organizationId,
    contactsRootContainerId: contactsContainer.rootContainerId,
    trashSystemSlot,
  });
  const store = useContactsStoreForContainer(
    contactsContainer.id,
    resolveTrashContainerForDocument,
  );
  const contactsSliceParams = useMemo<
    EngineSliceParamsMap["contacts"] | undefined
  >(
    () =>
      contactsContainer.id ? { containerId: contactsContainer.id } : undefined,
    [contactsContainer.id],
  );
  // If a ready legacy tree has no Contacts container yet, avoid querying every
  // container unfiltered; in rust-engine mode (legacy tree disabled/unready),
  // subscribe without a legacy container id so Rust contacts still populate.
  const contactsSliceEnabled =
    contactsContainer.id !== null || !containerContentsSnapshot.ready;
  const engineSlice = useContactsEngineSlice(contactsSliceParams, {
    enabled: contactsSliceEnabled,
  });
  const contextValue = useMemo<ContactsProviderContextValue>(
    () => ({
      canWrite: contactsContainer.canWrite,
      engineBacked: engineClient !== null,
      engineSlice,
      store,
    }),
    [contactsContainer.canWrite, engineClient, engineSlice, store],
  );

  useContactsSystemContainerBootstrap({
    canBootstrap: canBootstrapActiveContactsContainer,
    contactsSystemSlot,
    hasRootContainerId,
    isAuthenticated: containerContentsRuntime.auth.isAuthenticated,
    logError: tearleads.logError,
    ready: containerContentsSnapshot.ready,
    store: containerContentsStore,
  });

  return (
    <ContactsContext.Provider value={contextValue}>
      {children}
    </ContactsContext.Provider>
  );
}

export function useContacts(): ContactsContextValue {
  const contextValue = useContext(ContactsContext);
  if (!contextValue) {
    throw new Error("useContacts must be used within a ContactsProvider.");
  }
  const {
    canWrite,
    engineBacked = false,
    engineSlice = null,
    store,
  } = contextValue;

  const snapshot = useTearleadsExternalStoreSnapshot(store);
  // In Rust engine write mode, mutations route through the engine-backed
  // ContactsStore so write permission comes directly from the Contacts
  // container access level rather than waiting on a legacy store.
  const effectiveCanWrite = engineBacked
    ? canWrite
    : engineSlice?.status === "ready"
      ? snapshot.ready && canWrite
      : canWrite;
  const engineEntries = useMemo(
    () =>
      engineSlice?.status === "ready"
        ? mapEngineContactsToEntries(
            engineSlice.state.contacts,
            effectiveCanWrite,
          )
        : null,
    [effectiveCanWrite, engineSlice],
  );

  return useMemo(
    () => ({
      ...projectFacade(store, contactsContextStoreKeys),
      ...snapshot,
      canWrite: effectiveCanWrite,
      engineSlice,
      entries: engineEntries ?? snapshot.entries,
      ready: engineEntries !== null ? true : snapshot.ready,
    }),
    [effectiveCanWrite, engineEntries, engineSlice, snapshot, store],
  );
}
