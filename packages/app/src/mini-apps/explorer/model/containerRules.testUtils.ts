import {
  type ContainerNode,
  type DocumentSummary,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import {
  createExplorerContainerRulesContext,
  type ExplorerContainerRulesContext,
} from "./containerRules";

export const CONTACTS_SLOT = "contacts-slot";
export const TRASH_SLOT = "trash-slot";
export const CONTACTS_CONTAINER_ID = "contacts-container";
export const TRASH_CONTAINER_ID = "trash-container";

type RulesInput = Parameters<typeof createExplorerContainerRulesContext>[0];

/** The rules for a viewer in `org-1` whose Contacts and Trash have resolved. */
export function createTestRulesContext(
  overrides: Partial<RulesInput> & Pick<RulesInput, "selfContactIdentity">,
): ExplorerContainerRulesContext {
  return createExplorerContainerRulesContext({
    contactsContainerId: CONTACTS_CONTAINER_ID,
    contactsSystemSlot: CONTACTS_SLOT,
    currentOrganizationId: "org-1",
    trashSystemSlot: TRASH_SLOT,
    ...overrides,
  });
}

/** A synced folder under the root of `org-1` that the viewer administers. */
export function containerNode(
  overrides: Partial<ContainerNode> & Pick<ContainerNode, "id">,
): ContainerNode {
  return {
    effectiveAccessLevel: "admin",
    kind: "container",
    name: overrides.name ?? overrides.id,
    organizationId: "org-1",
    parentId: "root-container",
    syncState: syncedContainerDocumentObjectSyncState,
    ...overrides,
  };
}

/** The Contacts, Trash and user folders, each with `overrides` applied. */
export function createTestContainers(overrides: Partial<ContainerNode> = {}) {
  return {
    contactsContainer: containerNode({
      id: CONTACTS_CONTAINER_ID,
      systemSlot: CONTACTS_SLOT,
      ...overrides,
    }),
    trashContainer: containerNode({
      id: TRASH_CONTAINER_ID,
      systemSlot: TRASH_SLOT,
      ...overrides,
    }),
    userContainer: containerNode({ id: "user-container", ...overrides }),
  };
}

export function documentSummary(
  overrides: Partial<DocumentSummary> &
    Pick<DocumentSummary, "containerId" | "id">,
): DocumentSummary {
  return {
    documentId: "document-1",
    title: "Document",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}
