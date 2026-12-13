import { findUserSystemContainerNode } from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import {
  allUserSystemContainerSlots,
  findUserSystemContainer,
  type UserSystemContainer,
} from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
  DocumentSnapshot,
  EngineClient,
  Tearleads,
} from "@tearleads/client-sdk";
import { useEffect, useRef } from "react";
import { getSelfContactLocalId } from "../../stores/contacts/selfContact";
import { createEngineDocumentLinks } from "../../stores/explorer/engineDocumentLinks";
import {
  listEngineAllDocuments,
  loadEngineDocumentSummary,
} from "../engine/engineDocumentQueries";

const MIGRATION_PAGE_SIZE = 100;
const SELF_SYSTEM_FIELD_KEYS = new Set([
  "encapsulationPublicKey",
  "isSelf",
  "userId",
]);

function isUneditedAutoSelfContact(snapshot: DocumentSnapshot): boolean {
  if (snapshot.rows.length > 0 || snapshot.attachments.length > 0) return false;
  if (snapshot.text.trim().length > 0) return false;
  return Object.entries(snapshot.structuredFields).every(
    ([key, value]) => SELF_SYSTEM_FIELD_KEYS.has(key) || value.trim() === "",
  );
}

/**
 * This device's local-only Contacts copies that the account's folder
 * supersedes: every slot this install derives for Contacts, apart from the
 * slot of the folder in use. A copy on that same slot is the folder's twin,
 * which the SDK folds itself.
 */
function findSupersededLocalContactsNodes(input: {
  readonly activeNode: ContainerNode;
  readonly contactsContainer: UserSystemContainer;
  readonly currentOrganizationId: string | null | undefined;
  readonly currentRootContainerId: string | null | undefined;
  readonly nodes: ReadonlyArray<ContainerNode>;
}): ContainerNode[] {
  const derivedSlots = new Set(
    allUserSystemContainerSlots(input.contactsContainer),
  );
  return input.nodes.filter(
    (node) =>
      node.id !== input.activeNode.id &&
      node.syncState.status === "local-only" &&
      node.systemSlot != null &&
      node.systemSlot !== input.activeNode.systemSlot &&
      derivedSlots.has(node.systemSlot) &&
      (input.currentRootContainerId != null
        ? node.parentId === input.currentRootContainerId ||
          (input.currentOrganizationId != null &&
            node.organizationId === input.currentOrganizationId)
        : input.currentOrganizationId == null ||
          node.organizationId === input.currentOrganizationId),
  );
}

async function listAllContainerDocumentIds(
  tearleads: Tearleads,
  containerId: string,
  engineClient?: EngineClient | null | undefined,
): Promise<string[]> {
  if (engineClient) {
    const docs = await listEngineAllDocuments(engineClient, { containerId });
    return docs.map((doc) => doc.id);
  }
  const queries = tearleads.containerContents.documentQueries();
  const ids: string[] = [];
  let offset = 0;
  for (;;) {
    const page = await queries.listContainerDocumentSidebarWindow({
      containerId,
      limit: MIGRATION_PAGE_SIZE,
      offset,
    });
    for (const row of page.rows) ids.push(row.localId);
    if (page.rows.length === 0 || ids.length >= page.totalCount) break;
    offset += page.rows.length;
  }
  return ids;
}

async function migrateSingleLegacyContactDocument(input: {
  readonly engineClient?: EngineClient | null | undefined;
  readonly localId: string;
  readonly selfLocalId: string | null;
  readonly sourceContainerId: string;
  readonly targetContainerId: string;
  readonly tearleads: Tearleads;
}): Promise<boolean> {
  const {
    engineClient,
    localId,
    selfLocalId,
    sourceContainerId,
    targetContainerId,
    tearleads,
  } = input;
  const links = engineClient
    ? createEngineDocumentLinks(engineClient, tearleads)
    : tearleads.containerContents.documentLinks();
  const summary = engineClient
    ? await loadEngineDocumentSummary(engineClient, localId)
    : await tearleads.containerContents
        .documentQueries()
        .loadDocumentSummary(localId);
  if (!summary || summary.containerId !== sourceContainerId) return true;

  if (selfLocalId && summary.id === selfLocalId && !summary.documentId) {
    const docStore = links.openDocument({
      containerId: sourceContainerId,
      documentId: null,
      localId: summary.id,
    });
    if (
      (await docStore.ensureInitialized()) &&
      isUneditedAutoSelfContact(docStore.getSnapshot())
    ) {
      return links.discardLocalOnlyDocument(summary.id);
    }
  }

  const moved = await links.moveDocumentToContainer({
    expandNode: () => undefined,
    mergeDocumentSummary: () => undefined,
    note: summary,
    replaceLinkedContainers: true,
    setLinkedContainerIdsForDocument: () => undefined,
    sourceContainerId,
    targetContainerId,
  });
  return moved.note !== null;
}

/**
 * Migrates any contacts this device made in a superseded `local-only` Contacts
 * copy into the account's Contacts folder, and discards an unedited
 * auto-provisioned self contact so the folder does not gain a duplicate "You".
 * The copy is on another slot than the folder: the earlier-version slot of a
 * first launch, or the current slot beside an account folder on the earlier one.
 *
 * The empty local-only container row stays in local SQLite (system-slot
 * containers are non-deletable) and is hidden from Explorer by `activeSlots`.
 */
export async function migrateLocalLegacyContactsContainer(input: {
  readonly engineClient?: EngineClient | null | undefined;
  readonly isCurrent: () => boolean;
  readonly localLegacyContainerId: string;
  readonly signingFingerprint: string | null;
  readonly targetContactsContainerId: string;
  readonly tearleads: Tearleads;
}): Promise<boolean> {
  const {
    engineClient,
    isCurrent,
    localLegacyContainerId,
    signingFingerprint,
    targetContactsContainerId,
    tearleads,
  } = input;
  const selfLocalId = signingFingerprint
    ? getSelfContactLocalId(signingFingerprint)
    : null;
  const documentIds = await listAllContainerDocumentIds(
    tearleads,
    localLegacyContainerId,
    engineClient,
  );
  for (const localId of documentIds) {
    if (!isCurrent()) return false;
    const migrated = await migrateSingleLegacyContactDocument({
      engineClient,
      localId,
      selfLocalId,
      sourceContainerId: localLegacyContainerId,
      targetContainerId: targetContactsContainerId,
      tearleads,
    });
    if (!migrated) return false;
  }
  if (!isCurrent()) return false;
  if (engineClient) {
    const remaining = await listEngineAllDocuments(engineClient, {
      containerId: localLegacyContainerId,
      limit: 1,
    });
    return remaining.length === 0;
  }
  const remaining = await tearleads.containerContents
    .documentQueries()
    .listContainerDocumentSidebarWindow({
      containerId: localLegacyContainerId,
      limit: 1,
      offset: 0,
    });
  return remaining.totalCount === 0;
}

interface UseMigrateLocalLegacyContactsInput {
  readonly allowLegacyPersonalContacts?: boolean | undefined;
  readonly currentOrganizationId: string | null | undefined;
  readonly currentRootContainerId: string | null | undefined;
  readonly enabled: boolean;
  readonly engineClient?: EngineClient | null | undefined;
  readonly isAuthenticated: boolean;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly signingFingerprint: string | null;
  readonly snapshotNodes: ReadonlyArray<ContainerNode>;
  readonly snapshotReady: boolean;
  readonly store: ContainerContentsStore;
  readonly systemContainers: ReadonlyArray<UserSystemContainer>;
  readonly tearleads: Tearleads;
}

/**
 * The account's Contacts folder in use and the local-only copies to drain
 * into it, or null while the device has no account folder to drain into.
 * Whichever slot the account's folder is on, and however this install found
 * it (by a slot it derives, or by name), it is the one in use.
 */
export function planLocalContactsMigrations(input: {
  readonly allowLegacyPersonalContacts?: boolean | undefined;
  readonly currentOrganizationId: string | null | undefined;
  readonly currentRootContainerId: string | null | undefined;
  readonly snapshotNodes: ReadonlyArray<ContainerNode>;
  readonly systemContainers: ReadonlyArray<UserSystemContainer>;
}): {
  readonly activeNode: ContainerNode;
  /** The slot installs upload Contacts on. */
  readonly currentSlot: UserSystemContainer["systemSlot"];
  readonly supersededNodes: ReadonlyArray<ContainerNode>;
} | null {
  const contactsContainer = findUserSystemContainer(
    input.systemContainers,
    "contacts",
  );
  if (!contactsContainer) return null;
  const activeNode = findUserSystemContainerNode(
    input.snapshotNodes,
    contactsContainer,
    input.currentOrganizationId,
    input.currentRootContainerId,
    { allowLegacyPersonalContacts: input.allowLegacyPersonalContacts },
  );
  if (!activeNode || activeNode.syncState.status === "local-only") return null;
  return {
    activeNode,
    currentSlot: contactsContainer.systemSlot,
    supersededNodes: findSupersededLocalContactsNodes({
      activeNode,
      contactsContainer,
      currentOrganizationId: input.currentOrganizationId,
      currentRootContainerId: input.currentRootContainerId,
      nodes: input.snapshotNodes,
    }),
  };
}

/**
 * Brings a superseded copy's contacts into the account's folder. A copy made
 * on the earlier slot beside an account folder on the current one is moved to
 * that slot, where the SDK folds it into the folder as it folds any local
 * copy of a slot: the folder takes the copy's place wherever the copy was
 * shown, and the documents keep their ids, so the automatic self contact
 * joins the account's instead of being discarded. Every other copy, and one
 * that cannot move, is drained document by document.
 */
export async function foldOrDrainSupersededContacts(input: {
  readonly activeNode: ContainerNode;
  readonly currentSlot: UserSystemContainer["systemSlot"];
  readonly engineClient?: EngineClient | null | undefined;
  readonly isCurrent: () => boolean;
  readonly legacyNode: ContainerNode;
  readonly signingFingerprint: string | null;
  readonly store: Pick<ContainerContentsStore, "reslotLocalSystemContainer">;
  readonly tearleads: Tearleads;
}): Promise<boolean> {
  const { activeNode, currentSlot, legacyNode } = input;
  // The move folds only into a sibling: under another parent it would leave
  // a second copy on the current slot.
  if (
    activeNode.systemSlot === currentSlot &&
    legacyNode.parentId === activeNode.parentId
  ) {
    const moved = await input.store.reslotLocalSystemContainer(
      legacyNode.id,
      currentSlot,
    );
    if (moved?.id === activeNode.id) return true;
    // Moved without folding: the folder left the tree meanwhile. The copy now
    // shares its slot, and the next listing folds it. Nothing is drained.
    if (moved || !input.isCurrent()) return false;
  }
  return migrateLocalLegacyContactsContainer({
    engineClient: input.engineClient,
    isCurrent: input.isCurrent,
    localLegacyContainerId: legacyNode.id,
    signingFingerprint: input.signingFingerprint,
    targetContactsContainerId: activeNode.id,
    tearleads: input.tearleads,
  });
}

function startLegacyContactsMigrations(input: {
  readonly allowLegacyPersonalContacts?: boolean | undefined;
  readonly currentOrganizationId: string | null | undefined;
  readonly currentRootContainerId: string | null | undefined;
  readonly drainedKeys: Set<string>;
  readonly engineClient?: EngineClient | null | undefined;
  readonly isCurrent: () => boolean;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly migratingKeys: Set<string>;
  readonly signingFingerprint: string | null;
  readonly snapshotNodes: ReadonlyArray<ContainerNode>;
  readonly store: ContainerContentsStore;
  readonly systemContainers: ReadonlyArray<UserSystemContainer>;
  readonly tearleads: Tearleads;
}): void {
  const plan = planLocalContactsMigrations(input);
  if (!plan) return;
  const { activeNode } = plan;
  for (const legacyNode of plan.supersededNodes) {
    const migrationKey = `${legacyNode.id}\u0000${activeNode.id}`;
    if (
      input.migratingKeys.has(migrationKey) ||
      input.drainedKeys.has(migrationKey)
    ) {
      continue;
    }
    input.migratingKeys.add(migrationKey);
    void foldOrDrainSupersededContacts({
      activeNode,
      currentSlot: plan.currentSlot,
      engineClient: input.engineClient,
      isCurrent: input.isCurrent,
      legacyNode,
      signingFingerprint: input.signingFingerprint,
      store: input.store,
      tearleads: input.tearleads,
    })
      .then((drained) => {
        if (drained && input.isCurrent()) {
          input.drainedKeys.add(migrationKey);
        }
      })
      .catch((error: unknown) => {
        input.logError(
          "Failed to migrate local legacy Contacts container",
          error,
        );
      })
      .finally(() => {
        input.migratingKeys.delete(migrationKey);
      });
  }
}

export function useMigrateLocalLegacyContacts(
  input: UseMigrateLocalLegacyContactsInput,
): void {
  const {
    allowLegacyPersonalContacts,
    currentOrganizationId,
    currentRootContainerId,
    enabled,
    engineClient,
    isAuthenticated,
    logError,
    signingFingerprint,
    snapshotNodes,
    snapshotReady,
    store,
    systemContainers,
    tearleads,
  } = input;
  const migratingKeysRef = useRef<Set<string>>(new Set());
  const drainedKeysRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const scopeRef = useRef({
    currentOrganizationId,
    currentRootContainerId,
    enabled,
    isAuthenticated,
    store,
  });
  scopeRef.current = {
    currentOrganizationId,
    currentRootContainerId,
    enabled,
    isAuthenticated,
    store,
  };
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (!enabled || !isAuthenticated || !snapshotReady) return;
    startLegacyContactsMigrations({
      allowLegacyPersonalContacts,
      currentOrganizationId,
      currentRootContainerId,
      drainedKeys: drainedKeysRef.current,
      engineClient,
      isCurrent: () => {
        const latest = scopeRef.current;
        return (
          mountedRef.current &&
          latest.enabled &&
          latest.isAuthenticated &&
          latest.store === store &&
          latest.currentOrganizationId === currentOrganizationId &&
          latest.currentRootContainerId === currentRootContainerId
        );
      },
      logError,
      migratingKeys: migratingKeysRef.current,
      signingFingerprint,
      snapshotNodes,
      store,
      systemContainers,
      tearleads,
    });
  }, [
    allowLegacyPersonalContacts,
    currentOrganizationId,
    currentRootContainerId,
    enabled,
    engineClient,
    isAuthenticated,
    logError,
    signingFingerprint,
    snapshotNodes,
    snapshotReady,
    store,
    systemContainers,
    tearleads,
  ]);
}
