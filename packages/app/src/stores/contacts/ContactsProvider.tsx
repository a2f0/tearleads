import {
  getExplorerSystemContainerId,
  resolveActiveUserSystemContainerSlot,
} from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import { findUserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
  DocumentSummary,
  EngineSliceView,
} from "@tearleads/client-sdk";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useMemo,
} from "react";
import {
  defineFacadeKeys,
  projectFacade,
} from "../../providers/sdk/projectFacade";
import {
  type RuntimeSnapshot,
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { useRuntimeScopedMemo } from "../../providers/sdk/useRuntimeScopedMemo";
import {
  useTearleadsExternalStoreSnapshot,
  useTearleadsExternalValue,
} from "../../providers/sdk/useTearleadsSubscription";
import { useUserSystemContainers } from "../../providers/system-bootstrap/UserSystemContainersProvider";
import { useDeviceFirstContainerContents } from "../device-first/DeviceFirstProvider";
import {
  type DeleteToTrashTarget,
  ensureTrashSystemContainer,
  resolveDeleteToTrashTarget,
} from "../systemContainerTrash";
import type { ContactsStore } from "./contactStore";
import {
  resolveContactsProjectionRootContainerId,
  useContactsContainerHeldWhileTransitioning,
  useContactsSlotHeldWhileDeriving,
} from "./contactsSystemSlot";
import type { ContactsContextValue } from "./types";
import {
  mapEngineContactsToEntries,
  useContactsEngineState,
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
  };
}

function useContactsSystemContainerResolution(input: {
  appData: RuntimeSnapshot;
  nodes: Parameters<typeof resolveContactsContainer>[0]["nodes"];
  pendingInitialSignIn: boolean;
}) {
  const { appData, nodes, pendingInitialSignIn } = input;
  const systemContainers = useUserSystemContainers();
  const contactsSystemContainer = findUserSystemContainer(
    systemContainers,
    "contacts",
  );
  // Contacts is a personal system container. Activating a custom org changes
  // the tree runtime, but the Contacts projection must stay on the
  // authoritative default org.
  const projectionOrganizationId = appData.auth.isAuthenticated
    ? (appData.auth.defaultOrganizationId ?? null)
    : appData.auth.organizationId;
  const resolvedRootContainerId = appData.auth.isAuthenticated
    ? resolveContactsProjectionRootContainerId({
        activeOrganizationId: appData.auth.organizationId,
        activeRootContainerId: appData.state.documentContainerId,
        nodes,
        projectionOrganizationId,
      })
    : appData.state.documentContainerId;
  const contactsSystemSlot = resolveActiveUserSystemContainerSlot(
    nodes,
    contactsSystemContainer,
    projectionOrganizationId,
    resolvedRootContainerId,
    { allowLegacyPersonalContacts: true },
  );
  // Hold the displayed slot while the derived slot transitions; folder creation
  // belongs solely to SystemBootstrapProvider (`TLP-03-R14`).
  const shownContactsSystemSlot = useContactsSlotHeldWhileDeriving({
    deriving: contactsSystemContainer === null,
    identity: appData.crypto.signingFingerprint,
    systemSlot: contactsSystemSlot,
  });
  const resolvedContactsContainer = useMemo(() => {
    if (appData.auth.isAuthenticated && !projectionOrganizationId) {
      return {
        canWrite: false,
        id: null,
        organizationId: null,
        rootContainerId: null,
      };
    }

    return resolveContactsContainer({
      nodes,
      organizationId: projectionOrganizationId,
      rootContainerId: resolvedRootContainerId,
      systemSlot: shownContactsSystemSlot,
    });
  }, [
    appData.auth.isAuthenticated,
    projectionOrganizationId,
    resolvedRootContainerId,
    shownContactsSystemSlot,
    nodes,
  ]);
  const contactsContainer = useContactsContainerHeldWhileTransitioning({
    container: resolvedContactsContainer,
    holding:
      (appData.auth.isAuthenticated || pendingInitialSignIn) &&
      resolvedContactsContainer.id === null,
    identity: appData.crypto.signingFingerprint,
    nodes,
  });

  const trashSystemSlot = contactsContainer.organizationId
    ? deriveOrganizationTrashSystemSlot(contactsContainer.organizationId)
    : (findUserSystemContainer(systemContainers, "trash")?.systemSlot ?? null);
  return {
    contactsContainer,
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

const noopSubscribe = () => () => undefined;

export function ContactsProvider({ children }: PropsWithChildren) {
  const tearleads = useTearleads();
  const appData = useTearleadsRuntime();
  const pendingInitialSignIn = useTearleadsExternalValue(
    tearleads.session?.subscribe ?? noopSubscribe,
    () => tearleads.session?.snapshot?.pendingInitialSignIn === true,
  );
  const containerContentsRuntime = useRuntimeScopedMemo(
    () => tearleads.containerContents.workflowRuntime(),
    [tearleads],
  );
  const { containerStore: containerContentsStore } =
    useDeviceFirstContainerContents();
  const containerContentsSnapshot = useTearleadsExternalStoreSnapshot(
    containerContentsStore,
  );
  const { contactsContainer, trashSystemSlot } =
    useContactsSystemContainerResolution({
      appData,
      nodes: containerContentsSnapshot.nodes,
      pendingInitialSignIn,
    });
  const { engineClient, engineSlice } = useContactsEngineState({
    contactsContainerId: contactsContainer.id,
    containerContentsReady: containerContentsSnapshot.ready,
  });
  const resolveTrashContainerForDocument = useContactsTrashResolver({
    activeRootContainerId:
      containerContentsRuntime.state.documentContainerId ?? null,
    containerContentsStore,
    contactsOrganizationId: contactsContainer.organizationId,
    contactsRootContainerId: contactsContainer.rootContainerId,
    trashSystemSlot,
  });
  const store = useContactsStoreForContainer(
    contactsContainer.id,
    resolveTrashContainerForDocument,
  );
  const contextValue = useMemo<ContactsProviderContextValue>(
    () => ({
      canWrite: contactsContainer.canWrite,
      engineBacked: engineClient !== null,
      engineSlice,
      store,
    }),
    [contactsContainer.canWrite, engineClient, engineSlice, store],
  );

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
  const effectiveCanWrite =
    engineBacked || engineSlice?.status === "ready"
      ? snapshot.ready && canWrite
      : canWrite;
  const engineEntries = useMemo(
    () =>
      engineSlice?.status === "ready"
        ? mapEngineContactsToEntries(
            engineSlice.state.contacts,
            effectiveCanWrite,
            snapshot.entries,
          )
        : null,
    [effectiveCanWrite, engineSlice, snapshot.entries],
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
