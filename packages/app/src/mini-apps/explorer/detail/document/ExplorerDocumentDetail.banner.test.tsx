import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  type ContainerDocumentObjectSyncState,
  type ContainerDocumentQueries,
  type ContainerNode,
  type DocumentSummary,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import * as DocumentTypeRegistry from "../../../../document-types/registry";
import { EXPLORER_LABELS } from "../../labels";
import type { ExplorerDocumentBannerControls } from "../recovery/ExplorerDocumentAttentionBanner";
import { ExplorerDocumentDetail } from "./ExplorerDocumentDetail";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  cleanup();
});

function stubDocumentViewer() {
  const seenProps: Array<{
    initialEditing?: boolean;
    localId: string;
    readOnly?: boolean;
  }> = [];
  const StubApp = (props: {
    initialEditing?: boolean;
    localId: string;
    readOnly?: boolean;
  }) => {
    seenProps.push(props);
    return (
      <div
        data-initial-editing={String(Boolean(props.initialEditing))}
        data-readonly={String(Boolean(props.readOnly))}
        data-testid="stub-doc-app"
      />
    );
  };
  spies.push(
    spyOn(DocumentTypeRegistry, "getDocumentTypeDefinition").mockReturnValue({
      App: StubApp,
    } as unknown as ReturnType<
      typeof DocumentTypeRegistry.getDocumentTypeDefinition
    >),
  );
  return { seenProps };
}

function makeControls(): {
  controls: ExplorerDocumentBannerControls;
  calls: string[];
} {
  const calls: string[] = [];
  const controls: ExplorerDocumentBannerControls = {
    canMove: true,
    canSaveCopy: true,
    openCopyDocumentModal: (id) => calls.push(`copy:${id}`),
    openDiscardLocalDocumentModal: (id, kind) =>
      calls.push(`discard:${id}:${kind ?? "auto"}`),
    openMoveDocumentModal: (id) => calls.push(`move:${id}`),
    openRestoreDocumentModal: (id) => calls.push(`restore:${id}`),
    openWriteQueueEntryRoute: (key) => calls.push(`outgoing:${key}`),
    recoveryActions: {
      cancelContainerMove: async () => true,
      cancelDocumentMove: async (id) => {
        calls.push(`cancel-move:${id}`);
        return true;
      },
      confirmHeldPlace: async (input) => {
        calls.push(
          `confirm-place:${input.objectKind}:${input.localId}:${input.heldPath}`,
        );
        return true;
      },
      copyDocument: async () => null,
      discardBlockedContainerCreate: async () => true,
      discardDocumentEdits: async () => true,
      discardLocalDocument: async () => true,
      openBillingSettings: () => calls.push("billing"),
      openRecovery: () => calls.push("recovery"),
      openTwoFactorSettings: () => calls.push("2fa"),
      retryDocumentSync: async (id) => {
        calls.push(`retry:${id}`);
      },
    },
  };
  return { calls, controls };
}

function makeSummary(
  overrides: Partial<DocumentSummary> = {},
): DocumentSummary {
  return {
    containerId: "folder-1",
    documentId: "remote-doc-1",
    documentKind: "note",
    id: "doc-1",
    title: "Project Plan",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function detailElement(params: {
  accessibleOrganizationIds?: ReadonlyArray<string>;
  controls?: ExplorerDocumentBannerControls;
  inTrash?: boolean;
  loadOrphanedDocumentSummary?: ContainerDocumentQueries["loadOrphanedDocumentSummary"];
  nodes?: ReadonlyArray<ContainerNode>;
  readOnly?: boolean;
  selectedDocument: DocumentSummary;
  syncState: ContainerDocumentObjectSyncState;
}) {
  const documentQueries = {
    loadDocumentSyncState: async () => params.syncState,
    loadOrphanedDocumentSummary:
      params.loadOrphanedDocumentSummary ?? (async () => null),
  } as unknown as ContainerDocumentQueries;
  return (
    <ExplorerDocumentDetail
      accessibleOrganizationIds={params.accessibleOrganizationIds}
      bannerControls={params.controls}
      currentOrganizationId="org-1"
      currentSelfContactLocalId={null}
      currentSigningFingerprint={null}
      currentUserId="user-1"
      documentListRevision={0}
      documentQueries={documentQueries}
      inTrash={params.inTrash}
      initialEditing
      logError={mock(() => undefined)}
      nodes={params.nodes ?? []}
      onInitialEditingConsumed={() => undefined}
      onOpenMenu={() => undefined}
      online
      readOnly={params.readOnly ?? false}
      refreshError={null}
      selectedDocument={params.selectedDocument}
      showHeaderSyncIndicator={false}
    />
  );
}

function renderDetail(params: Parameters<typeof detailElement>[0]) {
  return render(detailElement(params));
}

async function renderReadOnlyErrorBanner(params: {
  bannerTitle: string;
  selectedDocument?: ReturnType<typeof makeSummary>;
  syncOverrides: Partial<typeof syncedContainerDocumentObjectSyncState>;
}) {
  stubDocumentViewer();
  const { calls, controls } = makeControls();
  const view = renderDetail({
    controls,
    selectedDocument: params.selectedDocument ?? makeSummary(),
    syncState: {
      ...syncedContainerDocumentObjectSyncState,
      status: "error",
      ...params.syncOverrides,
    },
  });
  await waitFor(() => expect(view.getByText(params.bannerTitle)).toBeTruthy());
  const viewer = view.getByTestId("stub-doc-app");
  expect(viewer.getAttribute("data-readonly")).toBe("true");
  return { calls, view, viewer };
}

test("remotely_purged document renders read-only with Save a copy and Discard local copy actions", async () => {
  const { calls, view, viewer } = await renderReadOnlyErrorBanner({
    bannerTitle: "Permanently deleted remotely",
    selectedDocument: makeSummary({ containerId: null }),
    syncOverrides: {
      category: "lifecycle",
      pendingUpdateCount: 2,
      refusalCode: "remotely_purged",
    },
  });
  expect(viewer.getAttribute("data-initial-editing")).toBe("false");

  fireEvent.click(
    view.getByRole("button", { name: EXPLORER_LABELS.documentSaveCopyAction }),
  );
  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.documentDiscardLocalCopyAction,
    }),
  );
  expect(calls).toEqual(["copy:doc-1", "discard:doc-1:local-copy"]);
});

test("write_access_denied locks editing and exposes Save a copy, Discard local edits, and Inspect Outgoing", async () => {
  const { calls, view } = await renderReadOnlyErrorBanner({
    bannerTitle: "Write access revoked",
    syncOverrides: {
      category: "access-lost",
      pendingUpdateCount: 1,
      refusalCode: "write_access_denied",
    },
  });

  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.writeQueueInspectOutgoingAction,
    }),
  );
  expect(calls).toEqual(["outgoing:document::doc-1"]);
});

const SHARED_CHILD: ReadonlyArray<ContainerNode> = [
  ["shared-1", "Shared", null] as const,
  ["folder-1", "Child", "shared-1"] as const,
].map(([id, name, parentId]) => ({
  id,
  kind: "container",
  name,
  organizationId: "org-1",
  parentId,
  syncState: syncedContainerDocumentObjectSyncState,
}));

test("the question before cancelling a move closes when the move has ended", async () => {
  stubDocumentViewer();
  const { calls, controls } = makeControls();
  const refused: ContainerDocumentObjectSyncState = {
    ...syncedContainerDocumentObjectSyncState,
    category: "access-lost",
    refusalCode: "move_access_denied",
    refusedMove: { returnContainerId: null },
    status: "blocked",
  };
  const detail = { controls, selectedDocument: makeSummary() };
  const view = renderDetail({ ...detail, syncState: refused });
  const cancelMove = { name: EXPLORER_LABELS.writeQueueCancelMoveAction };
  fireEvent.click(await view.findByRole("button", cancelMove));
  // The folder is not known, so the question says it in general.
  expect(view.getByRole("dialog").textContent).toContain(
    "It then stays in the folder where the server has it.",
  );

  view.rerender(
    detailElement({
      ...detail,
      syncState: syncedContainerDocumentObjectSyncState,
    }),
  );
  await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
  view.rerender(detailElement({ ...detail, syncState: refused }));
  await view.findByRole("button", cancelMove);
  expect(view.queryByRole("dialog")).toBeNull();
  expect(calls).toEqual([]);
});

test.each([
  ["move_access_denied", "access-lost", "Move could not complete"],
  ["destination_deleted", "limit-exceeded", "Move destination unavailable"],
  ["server_rejected", "sync-problem", "Sync problem"],
  ["two_factor_required", "waiting", "Two-factor authentication required"],
] as const)(
  "a note whose move was refused (%s) says that nothing is sent and asks before it is",
  async (refusalCode, category, title) => {
    stubDocumentViewer();
    const { calls, controls } = makeControls();
    const view = renderDetail({
      controls,
      nodes: SHARED_CHILD,
      selectedDocument: makeSummary(),
      // Nothing is written yet.
      syncState: {
        ...syncedContainerDocumentObjectSyncState,
        category,
        refusedMove: { returnContainerId: "folder-1" },
        refusalCode,
        status: "blocked",
      },
    });

    await waitFor(() => expect(view.getByText(title)).toBeTruthy());
    expect(view.container.textContent).toContain(
      EXPLORER_LABELS.writeQueueRefusedMoveHint,
    );
    const viewer = view.getByTestId("stub-doc-app");
    expect(viewer.getAttribute("data-readonly")).toBe("false");

    const cancelMove = { name: EXPLORER_LABELS.writeQueueCancelMoveAction };
    fireEvent.click(view.getByRole("button", cancelMove));
    const question = view.getByRole("dialog").textContent;
    expect(question).toContain(
      'It is then in "Shared / Child" again. Changes that waited',
    );
    expect(question).toContain("everyone with access to that folder can read");
    fireEvent.click(
      view.getByRole("button", {
        name: "Keep waiting",
      }),
    );
    expect(view.queryByRole("dialog")).toBeNull();
    expect(calls).toEqual([]);

    fireEvent.click(view.getByRole("button", cancelMove));
    const submit = view
      .getByRole("dialog")
      .querySelector('button[type="submit"]');
    if (!submit) throw new Error("Missing cancel confirmation");
    fireEvent.click(submit);
    expect(calls).toEqual(["cancel-move:doc-1"]);
    expect(view.queryByRole("dialog")).toBeNull();
  },
);

test("orphaned document distinguishes active-org orphan from detached-org orphan via loadOrphanedDocumentSummary", async () => {
  stubDocumentViewer();
  const { controls } = makeControls();
  const orphanSummary = makeSummary({ containerId: null });

  const activeOrphan = renderDetail({
    accessibleOrganizationIds: ["org-1"],
    controls,
    loadOrphanedDocumentSummary: async () => orphanSummary,
    selectedDocument: orphanSummary,
    syncState: syncedContainerDocumentObjectSyncState,
  });
  await waitFor(() =>
    expect(activeOrphan.getByText("Saved only on this device")).toBeTruthy(),
  );
  expect(
    activeOrphan.getByTestId("stub-doc-app").getAttribute("data-readonly"),
  ).toBe("true");
  expect(
    activeOrphan.getByRole("button", {
      name: EXPLORER_LABELS.documentMoveToFolderAction,
    }),
  ).toBeTruthy();

  cleanup();
  const detachedOrphan = renderDetail({
    accessibleOrganizationIds: ["org-1"],
    controls,
    loadOrphanedDocumentSummary: async () => null,
    selectedDocument: orphanSummary,
    syncState: syncedContainerDocumentObjectSyncState,
  });
  await waitFor(() =>
    expect(
      detachedOrphan.getByText("Organization no longer accessible"),
    ).toBeTruthy(),
  );
  expect(
    detachedOrphan.queryByRole("button", {
      name: EXPLORER_LABELS.documentMoveToFolderAction,
    }),
  ).toBeNull();
  expect(
    detachedOrphan.getByRole("button", {
      name: EXPLORER_LABELS.documentSaveCopyAction,
    }),
  ).toBeTruthy();
});

test("trashed document renders read-only with Restore action while non-trash readOnly does not show In Trash", async () => {
  stubDocumentViewer();
  const { calls, controls } = makeControls();
  const view = renderDetail({
    controls,
    inTrash: true,
    readOnly: true,
    selectedDocument: makeSummary({ containerId: "trash-container" }),
    syncState: syncedContainerDocumentObjectSyncState,
  });

  await waitFor(() => expect(view.getByText("In Trash")).toBeTruthy());
  expect(view.getByTestId("stub-doc-app").getAttribute("data-readonly")).toBe(
    "true",
  );
  fireEvent.click(
    view.getByRole("button", { name: EXPLORER_LABELS.documentRestoreAction }),
  );
  expect(calls).toEqual(["restore:doc-1"]);

  cleanup();
  const nonTrashReadOnly = renderDetail({
    controls,
    inTrash: false,
    readOnly: true,
    selectedDocument: makeSummary({ containerId: "folder-1" }),
    syncState: syncedContainerDocumentObjectSyncState,
  });
  expect(nonTrashReadOnly.queryByText("In Trash")).toBeNull();
});

test("errored document with zero pending edits does not offer Discard local edits", async () => {
  stubDocumentViewer();
  const { controls } = makeControls();
  const view = renderDetail({
    controls,
    selectedDocument: makeSummary(),
    syncState: {
      ...syncedContainerDocumentObjectSyncState,
      category: "access-lost",
      pendingAttachmentCount: 0,
      pendingUpdateCount: 0,
      refusalCode: "write_access_denied",
      status: "error",
    },
  });

  await waitFor(() =>
    expect(view.getByText("Write access revoked")).toBeTruthy(),
  );
  expect(
    view.queryByRole("button", {
      name: EXPLORER_LABELS.writeQueueDiscardAction,
    }),
  ).toBeNull();
});

test("switching from a detached orphan to an active-org orphan does not flash detached banner", async () => {
  stubDocumentViewer();
  const { controls } = makeControls();
  const detachedDoc = makeSummary({ containerId: null, id: "detached-1" });
  const activeDoc = makeSummary({ containerId: null, id: "active-1" });
  let resolveActive!: (summary: DocumentSummary | null) => void;
  const documentQueries = {
    loadDocumentSyncState: async () => syncedContainerDocumentObjectSyncState,
    loadOrphanedDocumentSummary: ({ localId }: { localId: string }) =>
      localId === "detached-1"
        ? Promise.resolve(null)
        : new Promise<DocumentSummary | null>((resolve) => {
            resolveActive = resolve;
          }),
  } as unknown as ContainerDocumentQueries;

  const baseProps = {
    accessibleOrganizationIds: ["org-1"],
    bannerControls: controls,
    currentOrganizationId: "org-1",
    currentSelfContactLocalId: null,
    currentSigningFingerprint: null,
    currentUserId: "user-1",
    documentListRevision: 0,
    documentQueries,
    initialEditing: false,
    logError: mock(() => undefined),
    nodes: [],
    onInitialEditingConsumed: () => undefined,
    onOpenMenu: () => undefined,
    online: true,
    readOnly: false,
    refreshError: null,
    showHeaderSyncIndicator: false,
  };

  const view = render(
    <ExplorerDocumentDetail {...baseProps} selectedDocument={detachedDoc} />,
  );
  await waitFor(() =>
    expect(view.getByText("Organization no longer accessible")).toBeTruthy(),
  );

  view.rerender(
    <ExplorerDocumentDetail {...baseProps} selectedDocument={activeDoc} />,
  );
  expect(view.queryByText("Organization no longer accessible")).toBeNull();
  expect(view.getByText("Saved only on this device")).toBeTruthy();
  resolveActive(activeDoc);
});
