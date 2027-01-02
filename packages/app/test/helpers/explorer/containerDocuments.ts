import {
  type ContainerDocumentQueries,
  type ContainerDocumentSidebarRow,
  type ContainerNode,
  createDomainScope,
  type DocumentSummary,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";

/** A folder about a person, whose primary document is {@link personContact}. */
export const personFolder: ContainerNode = {
  effectiveAccessLevel: "admin",
  id: "folder",
  kind: "container",
  name: "Person",
  organizationId: "org",
  parentId: null,
  primaryDocumentId: "remote-contact",
  syncState: syncedContainerDocumentObjectSyncState,
};

export const personContact: DocumentSummary = {
  containerId: "folder",
  documentId: "remote-contact",
  documentKind: "contact",
  id: "local-contact",
  title: "Ada",
  updatedAt: "now",
};

/** A synced document as the folder lists it: "Contact 3" for a contact 3. */
export function listedDocument(
  documentKind: "contact" | "note",
  index: number,
): ContainerDocumentSidebarRow {
  const title = documentKind === "contact" ? "Contact" : "Note";
  return {
    containerId: "folder",
    documentId: `remote-${documentKind}-${index}`,
    documentKind,
    localId: `${documentKind}-${index}`,
    syncState: syncedContainerDocumentObjectSyncState,
    title: `${title} ${index}`,
    updatedAt: null,
  };
}

/** What a view of the folder is given, where the folder lists nothing. */
export function personFolderProps() {
  return {
    documentQueries: {
      listContainerDocumentSidebarWindow: async () => ({
        rows: [],
        totalCount: 0,
      }),
      loadContainerDocumentSummary: async () => personContact,
    } as unknown as ContainerDocumentQueries,
    node: personFolder,
    readOnly: false,
    revision: 0,
    scope: createDomainScope(),
  };
}
