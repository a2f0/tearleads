import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  type ContainerNode,
  type DocumentSummary,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { WindowMenuProvider, WindowToolBar } from "@tearleads/windowing";
import {
  act,
  cleanup,
  fireEvent,
  render,
  within,
} from "@testing-library/react";
import * as DocumentTypeRegistry from "../../../../document-types/registry";
import {
  StructuredDocument,
  StructuredDocumentReadFields,
} from "../../../../document-types/shared/structured/StructuredDocument";
import { EXPLORER_ORPHANED_DOCUMENTS_ID } from "../../../../stores/explorer/orphanedDocuments";
import {
  type ExplorerContextMenuState,
  useExplorerContextMenu,
} from "../../context-menu/ExplorerContextMenu";
import { createCanonicalSelfContactIdentity } from "../../model/canonicalSelfContact.testUtils";
import { createExplorerContainerRulesContext } from "../../model/containerRules";
import {
  ExplorerDocumentDetail,
  getLinkedContainerDetails,
} from "./ExplorerDocumentDetail";
import type { ExplorerDocumentMenuOpener } from "./ExplorerDocumentHeader";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  cleanup();
});

const rulesContext = createExplorerContainerRulesContext({
  contactsContainerId: null,
  contactsSystemSlot: null,
  currentOrganizationId: "org-1",
  selfContactIdentity: await createCanonicalSelfContactIdentity("fingerprint"),
  trashSystemSlot: null,
});

function SearchableDocument() {
  return (
    <StructuredDocument
      fields={
        <StructuredDocumentReadFields
          fields={[{ label: "Issuer", value: "Acme Bank" }]}
        />
      }
    />
  );
}

function stubSearchableDocumentApp() {
  spies.push(
    spyOn(DocumentTypeRegistry, "getDocumentTypeDefinition").mockReturnValue({
      App: SearchableDocument,
    } as unknown as ReturnType<
      typeof DocumentTypeRegistry.getDocumentTypeDefinition
    >),
  );
}

function detailProps(
  selectedDocument: DocumentSummary,
  onOpenMenu: ExplorerDocumentMenuOpener,
) {
  const documentQueries = {
    loadDocumentSyncState: async () => syncedContainerDocumentObjectSyncState,
    loadOrphanedDocumentSummary: async () => null,
  } as unknown as ContainerDocumentQueries;
  return {
    currentSelfContactLocalId: null,
    currentSigningFingerprint: null,
    currentUserId: "user-1",
    documentListRevision: 0,
    documentQueries,
    initialEditing: false,
    logError: () => undefined,
    nodes: [],
    onInitialEditingConsumed: () => undefined,
    onOpenMenu,
    online: true,
    readOnly: false,
    refreshError: null,
    selectedDocument,
    showHeaderSyncIndicator: false,
  };
}

// Opens the header's menu through Explorer's own context-menu state.
function DocumentDetailWithMenu(props: {
  readonly opened: Array<ExplorerContextMenuState["id"]>;
  readonly selectedDocument: DocumentSummary;
}) {
  const { contextMenu, handleDocumentContextMenu } = useExplorerContextMenu(
    [],
    () => undefined,
    rulesContext,
    null,
    null,
  );
  if (contextMenu && !props.opened.includes(contextMenu.id)) {
    props.opened.push(contextMenu.id);
  }
  return (
    <ExplorerDocumentDetail
      {...detailProps(props.selectedDocument, handleDocumentContextMenu)}
    />
  );
}

const plan: DocumentSummary = {
  containerId: "folder-1",
  documentId: "remote-doc-1",
  documentKind: "note",
  id: "doc-1",
  title: "Project Plan",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

// Let the document's sync state load before asserting on the settled header.
const settle = () => act(async () => undefined);

test("the open document draws its Find box in the header beside its menu", async () => {
  stubSearchableDocumentApp();
  const view = render(
    <WindowMenuProvider>
      <WindowToolBar />
      <ExplorerDocumentDetail {...detailProps(plan, () => undefined)} />
    </WindowMenuProvider>,
  );
  await settle();
  const header = view.container.querySelector<HTMLElement>(
    ".explorer-document-header",
  );
  if (!header) {
    throw new Error("Document header did not render");
  }
  expect(within(header).getByLabelText("Find text")).toBeTruthy();
  expect(
    within(header).getByRole("button", {
      name: "Document actions: Project Plan",
    }),
  ).toBeTruthy();
  // The header box stands in for the toolbar's Find toggle.
  expect(view.queryByRole("button", { name: "Find" })).toBeNull();
});

test("the header menu opens the open document's own menu", async () => {
  stubSearchableDocumentApp();
  for (const [selectedDocument, containerId] of [
    [plan, "folder-1"],
    [{ ...plan, containerId: null }, EXPLORER_ORPHANED_DOCUMENTS_ID],
  ] as const) {
    const opened: Array<ExplorerContextMenuState["id"]> = [];
    const view = render(
      <DocumentDetailWithMenu
        opened={opened}
        selectedDocument={selectedDocument}
      />,
    );

    await settle();
    fireEvent.click(
      view.getByRole("button", { name: "Document actions: Project Plan" }),
    );

    expect(opened).toEqual([
      { containerId, kind: "document", localId: "doc-1" },
    ]);
    cleanup();
  }
});

const nodes = [
  {
    id: "root-container",
    kind: "container",
    name: "Root",
    organizationId: "org-1",
    parentId: null,
    syncState: syncedContainerDocumentObjectSyncState,
  },
  {
    icon: "playlist",
    id: "archive-container",
    kind: "container",
    name: "Archive",
    organizationId: "org-1",
    parentId: "root-container",
    syncState: syncedContainerDocumentObjectSyncState,
  },
] satisfies ReadonlyArray<ContainerNode>;

test("linked container details preserve order, names, and fallback labels", () => {
  expect(
    getLinkedContainerDetails(
      nodes,
      ["archive-container", "missing-container", "root-container"],
      "root-container",
    ),
  ).toEqual([
    {
      available: true,
      canWrite: true,
      icon: "playlist",
      id: "archive-container",
      isActive: false,
      label: "Archive",
    },
    {
      available: false,
      canWrite: false,
      icon: null,
      id: "missing-container",
      isActive: false,
      label: "missing-container",
    },
    {
      available: true,
      canWrite: true,
      icon: null,
      id: "root-container",
      isActive: true,
      label: "Root",
    },
  ]);
});

test("linked container details preserve first matching node names", () => {
  expect(
    getLinkedContainerDetails(
      [
        ...nodes,
        {
          id: "root-container",
          kind: "container",
          name: "Duplicate Root",
          organizationId: "org-1",
          parentId: null,
          syncState: syncedContainerDocumentObjectSyncState,
        },
      ],
      ["root-container"],
      "root-container",
    ),
  ).toEqual([
    {
      available: true,
      canWrite: true,
      icon: null,
      id: "root-container",
      isActive: true,
      label: "Root",
    },
  ]);
});
