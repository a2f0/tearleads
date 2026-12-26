import { afterEach, expect, test } from "bun:test";
import type { ContainerNode, DocumentSummary } from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  createExplorerContainerNode,
  createExplorerDocumentSummary,
} from "../../../../test/helpers/explorer-hooks/documentActionTestFixtures";
import {
  createExplorerOrphanedDocumentsNode,
  EXPLORER_ORPHANED_DOCUMENTS_ID,
} from "../../../stores/explorer/orphanedDocuments";
import { useExplorerSelection } from "./useExplorerSelection";

afterEach(() => {
  cleanup();
});

const root = createExplorerContainerNode("root-container", {
  name: "Root",
  parentId: null,
});
const nodes: ReadonlyArray<ContainerNode> = [root];

const replacedRoot = createExplorerContainerNode("replaced-root", {
  organizationId: "org-2",
  parentId: null,
});

function replacedChild(id: string, systemSlot: string): ContainerNode {
  return createExplorerContainerNode(id, {
    organizationId: "org-2",
    parentId: "replaced-root",
    systemSlot,
  });
}

const localContactsNode = createExplorerContainerNode("local-contacts", {
  organizationId: "",
  systemSlot: "slot",
});
const replacedContactsNodes: ReadonlyArray<ContainerNode> = [
  replacedRoot,
  replacedChild("trash", "trash-slot"),
  replacedChild("contacts", "slot"),
];

function renderSelection(
  initialNodes: ReadonlyArray<ContainerNode>,
  initialDocuments: ReadonlyArray<DocumentSummary> = [],
) {
  return renderHook(
    ({
      current,
      documents,
    }: {
      current: ReadonlyArray<ContainerNode>;
      documents: ReadonlyArray<DocumentSummary>;
    }) => useExplorerSelection(current, documents),
    { initialProps: { current: initialNodes, documents: initialDocuments } },
  );
}

async function expectSelectedId(
  view: { result: { current: { selectedId: string | null } } },
  expectedId: string | null,
) {
  await waitFor(() => {
    expect(view.result.current.selectedId).toBe(expectedId);
  });
}

async function renderPendingRootDocumentSelection() {
  const view = renderSelection(nodes, []);
  await expectSelectedId(view, "root-container");
  act(() => {
    view.result.current.selectDocument("document-1", "root-container");
  });
  return view;
}

function renderWithSelectedContainer(node: ContainerNode) {
  const view = renderSelection([root, node]);
  act(() => view.result.current.setSelectedId(node.id));
  return view;
}

test("pending document selection remains active until the summary loads", async () => {
  const view = await renderPendingRootDocumentSelection();

  expect(view.result.current.selectedId).toBe("document-1");
  expect(view.result.current.activeContainerId).toBe("root-container");
  expect(view.result.current.selectedDocument).toBeUndefined();

  view.rerender({
    current: nodes,
    documents: [createExplorerDocumentSummary()],
  });

  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("document-1");
    expect(view.result.current.activeContainerId).toBe("root-container");
    expect(view.result.current.selectedDocument?.id).toBe("document-1");
  });
});

test("pending linked document selection keeps the clicked container active", async () => {
  const view = await renderPendingRootDocumentSelection();

  view.rerender({
    current: nodes,
    documents: [
      createExplorerDocumentSummary({ containerId: "source-container" }),
    ],
  });

  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("document-1");
    expect(view.result.current.activeContainerId).toBe("root-container");
    expect(view.result.current.selectedDocument?.containerId).toBe(
      "source-container",
    );
  });
});

test("unknown non-document selection still falls back to the first container", async () => {
  const view = renderSelection(nodes, []);

  await expectSelectedId(view, "root-container");
  act(() => {
    view.result.current.setSelectedId("missing-item");
  });
  await expectSelectedId(view, "root-container");
});

test("an orphan selection stays in the recovery collection and follows a later move", async () => {
  const orphanNodes = [
    ...nodes,
    createExplorerOrphanedDocumentsNode("org-1", "Orphaned Documents"),
  ];
  const view = renderSelection(orphanNodes, []);

  act(() => {
    view.result.current.selectDocument(
      "document-1",
      EXPLORER_ORPHANED_DOCUMENTS_ID,
    );
  });
  view.rerender({
    current: orphanNodes,
    documents: [createExplorerDocumentSummary({ containerId: null })],
  });

  await waitFor(() => {
    expect(view.result.current.selectedDocument?.containerId).toBeNull();
    expect(view.result.current.activeContainerId).toBe(
      EXPLORER_ORPHANED_DOCUMENTS_ID,
    );
  });

  view.rerender({
    current: orphanNodes,
    documents: [createExplorerDocumentSummary()],
  });
  await waitFor(() => {
    expect(view.result.current.activeContainerId).toBe("root-container");
  });
});

test("a cached orphan does not activate a hidden recovery collection", async () => {
  const orphan = createExplorerDocumentSummary({ containerId: null });
  const view = renderSelection(nodes, [orphan]);

  await expectSelectedId(view, "root-container");
  act(() => view.result.current.setSelectedId(orphan.id));

  await waitFor(() => {
    expect(view.result.current.selectedDocument?.id).toBe(orphan.id);
    expect(view.result.current.activeContainerId).toBeNull();
  });
});

// #2393: a recovered device replaces its locally created Contacts, which has
// no organization yet, with the identity's existing one under a new id.
test("a replaced device-local system container keeps its selection", async () => {
  const view = renderWithSelectedContainer(localContactsNode);

  view.rerender({ current: replacedContactsNodes, documents: [] });

  await expectSelectedId(view, "contacts");
});

test("switching organizations with a system container selected resets to the root", async () => {
  const trash = createExplorerContainerNode("org-1-trash", {
    systemSlot: "trash-slot",
  });
  const view = renderWithSelectedContainer(trash);

  view.rerender({
    current: [replacedRoot, replacedChild("org-2-trash", "trash-slot")],
    documents: [],
  });

  await expectSelectedId(view, "replaced-root");
});

test("an ambiguous slot falls back to the root", async () => {
  const view = renderWithSelectedContainer(localContactsNode);

  view.rerender({
    current: [
      replacedRoot,
      replacedChild("contacts-a", "slot"),
      replacedChild("contacts-b", "slot"),
    ],
    documents: [],
  });

  await expectSelectedId(view, "replaced-root");
});

test("only the vanished selection follows its slot, not a later unknown id", async () => {
  const view = renderWithSelectedContainer(localContactsNode);
  act(() => view.result.current.setSelectedId("missing-item"));

  await expectSelectedId(view, "root-container");
});

// The usual root-first order: reconciliation first moves the local Contacts
// under the remote root, giving it the remote organization, and only a later
// batch replaces it with the identity's own Contacts.
test("a local system container moved under the remote root still follows its replacement", async () => {
  const view = renderWithSelectedContainer(localContactsNode);

  view.rerender({
    current: [replacedRoot, { ...replacedChild("local-contacts", "slot") }],
    documents: [],
  });
  await expectSelectedId(view, "local-contacts");

  view.rerender({
    current: [replacedRoot, replacedChild("contacts", "slot")],
    documents: [],
  });
  await expectSelectedId(view, "contacts");
});

// A recovered pane's tree can reload through an empty and a root-only state
// before the identity's own Contacts arrives in a later batch.
test("a replaced device-local system container is followed through a reload", async () => {
  const view = renderWithSelectedContainer(localContactsNode);

  view.rerender({ current: [], documents: [] });
  await expectSelectedId(view, null);
  view.rerender({ current: [replacedRoot], documents: [] });
  await expectSelectedId(view, "replaced-root");

  view.rerender({ current: replacedContactsNodes, documents: [] });
  await expectSelectedId(view, "contacts");
});

test("choosing another container stops following a replaced system container", async () => {
  const view = renderWithSelectedContainer(localContactsNode);

  view.rerender({ current: [], documents: [] });
  view.rerender({
    current: [replacedRoot, replacedChild("trash", "trash-slot")],
    documents: [],
  });
  await expectSelectedId(view, "replaced-root");
  act(() => view.result.current.setSelectedId("trash"));

  view.rerender({ current: replacedContactsNodes, documents: [] });
  await expectSelectedId(view, "trash");
});

test("a synced system container does not follow its slot through a reload", async () => {
  const trash = createExplorerContainerNode("org-1-trash", {
    systemSlot: "trash-slot",
  });
  const view = renderWithSelectedContainer(trash);

  view.rerender({ current: [], documents: [] });
  view.rerender({ current: [replacedRoot], documents: [] });
  view.rerender({
    current: [replacedRoot, replacedChild("org-2-trash", "trash-slot")],
    documents: [],
  });

  await expectSelectedId(view, "replaced-root");
});

const otherOrgRoot = createExplorerContainerNode("0000-ops-root", {
  name: "/",
  organizationId: "org-ops",
  parentId: null,
});
const personalRoot = createExplorerContainerNode("ffff-personal-root", {
  name: "/",
  organizationId: "org-personal",
  parentId: null,
});

test("defaults to the preferred active organization root when another org root sorts first", async () => {
  const view = renderHook(() =>
    useExplorerSelection([otherOrgRoot, personalRoot], [], {
      preferredOrganizationId: "org-personal",
      preferredRootContainerId: "ffff-personal-root",
    }),
  );

  expect(view.result.current.selectedNode?.id).toBe("ffff-personal-root");
  await expectSelectedId(view, "ffff-personal-root");
});

test("falls back to preferred organization root and skips virtual and system roots", async () => {
  const orphanedRoot = createExplorerOrphanedDocumentsNode(
    "org-personal",
    "Orphaned Documents",
  );
  const metadataRoot = createExplorerContainerNode("0001-metadata-root", {
    name: "Metadata",
    organizationId: "org-personal",
    parentId: null,
    systemSlot: "metadata-slot",
  });
  const view = renderHook(() =>
    useExplorerSelection(
      [otherOrgRoot, orphanedRoot, metadataRoot, personalRoot],
      [],
      {
        preferredOrganizationId: "org-personal",
        preferredRootContainerId: "0000-ops-root",
      },
    ),
  );

  await expectSelectedId(view, "ffff-personal-root");
});

test("retargets an auto-default selection when active org hydrates, but preserves explicit selection", async () => {
  const allNodes = [otherOrgRoot, personalRoot];
  const view = renderHook(
    ({
      preferredOrganizationId,
      preferredRootContainerId,
    }: {
      preferredOrganizationId: string | null;
      preferredRootContainerId: string | null;
    }) =>
      useExplorerSelection(allNodes, [], {
        preferredOrganizationId,
        preferredRootContainerId,
      }),
    {
      initialProps: {
        preferredOrganizationId: null as string | null,
        preferredRootContainerId: null as string | null,
      },
    },
  );

  await expectSelectedId(view, "0000-ops-root");

  view.rerender({
    preferredOrganizationId: "org-personal",
    preferredRootContainerId: "ffff-personal-root",
  });
  await expectSelectedId(view, "ffff-personal-root");

  act(() => {
    view.result.current.setSelectedId("0000-ops-root");
  });
  expect(view.result.current.selectedId).toBe("0000-ops-root");

  view.rerender({
    preferredOrganizationId: "org-third",
    preferredRootContainerId: "ffff-personal-root",
  });
  await expectSelectedId(view, "0000-ops-root");
});
