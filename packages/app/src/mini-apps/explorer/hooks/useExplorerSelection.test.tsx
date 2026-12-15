import { afterEach, expect, test } from "bun:test";
import type { ContainerNode, DocumentSummary } from "@tearleads/client-sdk";
import { syncedContainerDocumentObjectSyncState } from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  createExplorerOrphanedDocumentsNode,
  EXPLORER_ORPHANED_DOCUMENTS_ID,
} from "../../../stores/explorer/orphanedDocuments";
import { useExplorerSelection } from "./useExplorerSelection";

afterEach(() => {
  cleanup();
});

const nodes: ContainerNode[] = [
  {
    id: "root-container",
    kind: "container",
    name: "Root",
    organizationId: "org-1",
    parentId: null,
    syncState: syncedContainerDocumentObjectSyncState,
  },
];

function createDocumentSummary(
  overrides: Partial<DocumentSummary> = {},
): DocumentSummary {
  return {
    containerId: "root-container",
    documentId: "remote-document-1",
    id: "document-1",
    title: "Document 1",
    updatedAt: "2026-05-17T00:00:00.000Z",
    ...overrides,
  };
}

test("pending document selection remains active until the summary loads", async () => {
  const initialProps: { documents: ReadonlyArray<DocumentSummary> } = {
    documents: [],
  };
  const view = renderHook(
    ({ documents }: { documents: ReadonlyArray<DocumentSummary> }) =>
      useExplorerSelection(nodes, documents),
    { initialProps },
  );

  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("root-container");
  });

  act(() => {
    view.result.current.selectDocument("document-1", "root-container");
  });

  expect(view.result.current.selectedId).toBe("document-1");
  expect(view.result.current.activeContainerId).toBe("root-container");
  expect(view.result.current.selectedDocument).toBeUndefined();

  view.rerender({ documents: [createDocumentSummary()] });

  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("document-1");
    expect(view.result.current.activeContainerId).toBe("root-container");
    expect(view.result.current.selectedDocument?.id).toBe("document-1");
  });
});

test("pending linked document selection keeps the clicked container active", async () => {
  const initialProps: { documents: ReadonlyArray<DocumentSummary> } = {
    documents: [],
  };
  const view = renderHook(
    ({ documents }: { documents: ReadonlyArray<DocumentSummary> }) =>
      useExplorerSelection(nodes, documents),
    { initialProps },
  );

  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("root-container");
  });

  act(() => {
    view.result.current.selectDocument("document-1", "root-container");
  });

  view.rerender({
    documents: [createDocumentSummary({ containerId: "source-container" })],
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
  const view = renderHook(() => useExplorerSelection(nodes, []));

  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("root-container");
  });

  act(() => {
    view.result.current.setSelectedId("missing-item");
  });

  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("root-container");
  });
});

test("an orphan selection stays in the recovery collection and follows a later move", async () => {
  const orphanNodes = [
    ...nodes,
    createExplorerOrphanedDocumentsNode("org-1", "Orphaned Documents"),
  ];
  const initialProps: { documents: ReadonlyArray<DocumentSummary> } = {
    documents: [],
  };
  const view = renderHook(
    ({ documents }: { documents: ReadonlyArray<DocumentSummary> }) =>
      useExplorerSelection(orphanNodes, documents),
    { initialProps },
  );

  act(() => {
    view.result.current.selectDocument(
      "document-1",
      EXPLORER_ORPHANED_DOCUMENTS_ID,
    );
  });
  view.rerender({
    documents: [createDocumentSummary({ containerId: null })],
  });

  await waitFor(() => {
    expect(view.result.current.selectedDocument?.containerId).toBeNull();
    expect(view.result.current.activeContainerId).toBe(
      EXPLORER_ORPHANED_DOCUMENTS_ID,
    );
  });

  view.rerender({ documents: [createDocumentSummary()] });
  await waitFor(() => {
    expect(view.result.current.activeContainerId).toBe("root-container");
  });
});

test("a cached orphan does not activate a hidden recovery collection", async () => {
  const orphan = createDocumentSummary({ containerId: null });
  const view = renderHook(() => useExplorerSelection(nodes, [orphan]));

  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("root-container");
  });
  act(() => view.result.current.setSelectedId(orphan.id));

  await waitFor(() => {
    expect(view.result.current.selectedDocument?.id).toBe(orphan.id);
    expect(view.result.current.activeContainerId).toBeNull();
  });
});

function containerNode(
  id: string,
  overrides: Partial<ContainerNode> = {},
): ContainerNode {
  return {
    id,
    kind: "container",
    name: id,
    organizationId: "org-1",
    parentId: "root-container",
    syncState: syncedContainerDocumentObjectSyncState,
    ...overrides,
  };
}

function renderSelection(initialNodes: ReadonlyArray<ContainerNode>) {
  return renderHook(
    ({ current }: { current: ReadonlyArray<ContainerNode> }) =>
      useExplorerSelection(current, []),
    { initialProps: { current: initialNodes } },
  );
}

const root = containerNode("root-container", { name: "Root", parentId: null });

const replacedRoot = containerNode("replaced-root", {
  organizationId: "org-2",
  parentId: null,
});

function replacedChild(id: string, systemSlot: string): ContainerNode {
  return containerNode(id, {
    organizationId: "org-2",
    parentId: "replaced-root",
    systemSlot,
  });
}

// #2393: a recovered device replaces its locally created Contacts, which has
// no organization yet, with the identity's existing one under a new id.
test("a replaced device-local system container keeps its selection", async () => {
  const localContacts = containerNode("local-contacts", {
    organizationId: "",
    systemSlot: "slot",
  });
  const view = renderSelection([root, localContacts]);
  act(() => view.result.current.setSelectedId("local-contacts"));

  view.rerender({
    current: [
      replacedRoot,
      replacedChild("trash", "trash-slot"),
      replacedChild("contacts", "slot"),
    ],
  });

  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("contacts");
  });
});

test("switching organizations with a system container selected resets to the root", async () => {
  const trash = containerNode("org-1-trash", { systemSlot: "trash-slot" });
  const view = renderSelection([root, trash]);
  act(() => view.result.current.setSelectedId("org-1-trash"));

  view.rerender({
    current: [replacedRoot, replacedChild("org-2-trash", "trash-slot")],
  });

  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("replaced-root");
  });
});

test("an ambiguous slot falls back to the root", async () => {
  const localContacts = containerNode("local-contacts", {
    organizationId: "",
    systemSlot: "slot",
  });
  const view = renderSelection([root, localContacts]);
  act(() => view.result.current.setSelectedId("local-contacts"));

  view.rerender({
    current: [
      replacedRoot,
      replacedChild("contacts-a", "slot"),
      replacedChild("contacts-b", "slot"),
    ],
  });

  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("replaced-root");
  });
});

test("only the vanished selection follows its slot, not a later unknown id", async () => {
  const localContacts = containerNode("local-contacts", {
    organizationId: "",
    systemSlot: "slot",
  });
  const view = renderSelection([root, localContacts]);
  act(() => view.result.current.setSelectedId("local-contacts"));
  act(() => view.result.current.setSelectedId("missing-item"));

  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("root-container");
  });
});

// The usual root-first order: reconciliation first moves the local Contacts
// under the remote root, giving it the remote organization, and only a later
// batch replaces it with the identity's own Contacts.
test("a local system container moved under the remote root still follows its replacement", async () => {
  const localContacts = containerNode("local-contacts", {
    organizationId: "",
    systemSlot: "slot",
  });
  const view = renderSelection([root, localContacts]);
  act(() => view.result.current.setSelectedId("local-contacts"));

  view.rerender({
    current: [replacedRoot, { ...replacedChild("local-contacts", "slot") }],
  });
  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("local-contacts");
  });

  view.rerender({ current: [replacedRoot, replacedChild("contacts", "slot")] });
  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("contacts");
  });
});

// A recovered pane's tree can reload through an empty and a root-only state
// before the identity's own Contacts arrives in a later batch.
test("a replaced device-local system container is followed through a reload", async () => {
  const localContacts = containerNode("local-contacts", {
    organizationId: "",
    systemSlot: "slot",
  });
  const view = renderSelection([root, localContacts]);
  act(() => view.result.current.setSelectedId("local-contacts"));

  view.rerender({ current: [] });
  await waitFor(() => {
    expect(view.result.current.selectedId).toBeNull();
  });
  view.rerender({ current: [replacedRoot] });
  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("replaced-root");
  });

  view.rerender({
    current: [
      replacedRoot,
      replacedChild("trash", "trash-slot"),
      replacedChild("contacts", "slot"),
    ],
  });
  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("contacts");
  });
});

test("choosing another container stops following a replaced system container", async () => {
  const localContacts = containerNode("local-contacts", {
    organizationId: "",
    systemSlot: "slot",
  });
  const view = renderSelection([root, localContacts]);
  act(() => view.result.current.setSelectedId("local-contacts"));

  view.rerender({ current: [] });
  view.rerender({
    current: [replacedRoot, replacedChild("trash", "trash-slot")],
  });
  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("replaced-root");
  });
  act(() => view.result.current.setSelectedId("trash"));

  view.rerender({
    current: [
      replacedRoot,
      replacedChild("trash", "trash-slot"),
      replacedChild("contacts", "slot"),
    ],
  });
  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("trash");
  });
});

test("a synced system container does not follow its slot through a reload", async () => {
  const trash = containerNode("org-1-trash", { systemSlot: "trash-slot" });
  const view = renderSelection([root, trash]);
  act(() => view.result.current.setSelectedId("org-1-trash"));

  view.rerender({ current: [] });
  view.rerender({ current: [replacedRoot] });
  view.rerender({
    current: [replacedRoot, replacedChild("org-2-trash", "trash-slot")],
  });

  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("replaced-root");
  });
});

const otherOrgRoot = containerNode("0000-ops-root", {
  name: "/",
  organizationId: "org-ops",
  parentId: null,
});
const personalRoot = containerNode("ffff-personal-root", {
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
  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("ffff-personal-root");
  });
});

test("falls back to preferred organization root and skips virtual and system roots", async () => {
  const orphanedRoot = createExplorerOrphanedDocumentsNode(
    "org-personal",
    "Orphaned Documents",
  );
  const metadataRoot = containerNode("0001-metadata-root", {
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

  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("ffff-personal-root");
  });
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

  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("0000-ops-root");
  });

  view.rerender({
    preferredOrganizationId: "org-personal",
    preferredRootContainerId: "ffff-personal-root",
  });

  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("ffff-personal-root");
  });

  act(() => {
    view.result.current.setSelectedId("0000-ops-root");
  });
  expect(view.result.current.selectedId).toBe("0000-ops-root");

  view.rerender({
    preferredOrganizationId: "org-third",
    preferredRootContainerId: "ffff-personal-root",
  });
  await waitFor(() => {
    expect(view.result.current.selectedId).toBe("0000-ops-root");
  });
});
