import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  type ContainerDocumentLinks,
  type ContainerDocumentQueries,
  type ContainerNode,
  createDomainScope,
  type DocumentSummary,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import * as AppNavigationProvider from "../../../../navigation/AppNavigationProvider";
import { EXPLORER_ORPHANED_DOCUMENTS_ID } from "../../../../stores/explorer/orphanedDocuments";
import { EXPLORER_LABELS } from "../../labels";
import { useExplorerRecoveryDocumentActions } from "./useExplorerRecoveryDocumentActions";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  cleanup();
});

function makeSummary(
  overrides: Partial<DocumentSummary> = {},
): DocumentSummary {
  return {
    containerId: "folder-1",
    documentId: "remote-doc-1",
    documentKind: "note",
    id: "local-doc-1",
    title: "Draft note",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function setupActions(
  overrides: {
    cancelContainerMove?: (containerId: string) => Promise<boolean>;
    copyDocumentToContainer?: ContainerDocumentLinks["copyDocumentToContainer"];
    discardBlockedContainerCreate?: (containerId: string) => Promise<boolean>;
    discardLocalOnlyDocument?: ContainerDocumentLinks["discardLocalOnlyDocument"];
    discardOrphanedDocument?: ContainerDocumentLinks["discardOrphanedDocument"];
    cancelDocumentMove?: ContainerDocumentLinks["cancelDocumentMove"];
    loadDocumentSummary?: ContainerDocumentQueries["loadDocumentSummary"];
    nodes?: ReadonlyArray<ContainerNode>;
    retryPendingWriteItem?: ContainerDocumentQueries["retryPendingWriteItem"];
    selectedDocumentId?: string | null;
  } = {},
) {
  const openMiniApp = mock(() => undefined);
  spies.push(
    spyOn(AppNavigationProvider, "useAppNavigationActions").mockReturnValue({
      openMiniApp,
    } as unknown as ReturnType<
      typeof AppNavigationProvider.useAppNavigationActions
    >),
  );

  const bumpDocumentListRevision = mock(() => undefined);
  const expandNode = mock(() => undefined);
  const logError = mock(() => undefined);
  const mergeDocumentSummary = mock(() => undefined);
  const onDocumentLinksChanged = mock(() => undefined);
  const reportBackgroundError = mock(() => undefined);
  const selectExplorerDocument = mock(() => undefined);
  const selectExplorerItem = mock(() => undefined);
  const setLinkedContainerIdsForDocument = mock(() => undefined);

  const copyDocumentToContainer =
    overrides.copyDocumentToContainer ??
    mock(async () => ({
      skippedAttachmentNames: [],
      summary: makeSummary({ containerId: "target-folder", id: "copied-doc" }),
    }));
  const discardLocalOnlyDocument =
    overrides.discardLocalOnlyDocument ?? mock(async () => true);
  const discardOrphanedDocument =
    overrides.discardOrphanedDocument ?? mock(async () => true);
  const cancelDocumentMove =
    overrides.cancelDocumentMove ??
    mock(async () => ({
      cancelled: true,
      restoredContainerId: "folder-1",
    }));
  const loadDocumentSummary =
    overrides.loadDocumentSummary ?? mock(async () => makeSummary());
  const retryPendingWriteItem =
    overrides.retryPendingWriteItem ?? mock(async () => true);

  const domainScope = createDomainScope();
  const hook = renderHook(() =>
    useExplorerRecoveryDocumentActions({
      bumpDocumentListRevision,
      cancelContainerMove: overrides.cancelContainerMove,
      discardBlockedContainerCreate: overrides.discardBlockedContainerCreate,
      documentLinks: {
        cancelDocumentMove,
        copyDocumentToContainer,
        discardLocalOnlyDocument,
        discardOrphanedDocument,
      } as unknown as ContainerDocumentLinks,
      documentQueries: {
        loadDocumentSummary,
        retryPendingWriteItem,
      } as unknown as ContainerDocumentQueries,
      domainScope,
      expandNode,
      logError,
      mergeDocumentSummary,
      nodes: overrides.nodes ?? [],
      onDocumentLinksChanged,
      reportBackgroundError,
      selectedDocumentId: overrides.selectedDocumentId ?? null,
      selectExplorerDocument,
      selectExplorerItem,
      setLinkedContainerIdsForDocument,
    }),
  );

  return {
    actions: () => hook.result.current,
    bumpDocumentListRevision,
    cancelDocumentMove,
    copyDocumentToContainer,
    discardLocalOnlyDocument,
    discardOrphanedDocument,
    expandNode,
    logError,
    mergeDocumentSummary,
    onDocumentLinksChanged,
    openMiniApp,
    reportBackgroundError,
    retryPendingWriteItem,
    selectExplorerDocument,
    selectExplorerItem,
  };
}

test("copyDocument salvages orphaned docs cross-org but restricts placed docs to same-org when writable folders exist", async () => {
  const orphanCtx = setupActions({
    loadDocumentSummary: async () =>
      makeSummary({ containerId: null, id: "detached-doc" }),
  });
  const copied = await act(() =>
    orphanCtx.actions().copyDocument("detached-doc", "target-folder"),
  );

  expect(copied?.summary.id).toBe("copied-doc");
  expect(orphanCtx.copyDocumentToContainer).toHaveBeenCalledWith({
    allowCrossOrganizationCopy: true,
    sourceLocalId: "detached-doc",
    targetContainerId: "target-folder",
  });
  expect(orphanCtx.mergeDocumentSummary).toHaveBeenCalledTimes(1);
  expect(orphanCtx.bumpDocumentListRevision).toHaveBeenCalledTimes(1);
  expect(orphanCtx.onDocumentLinksChanged).toHaveBeenCalledWith([
    "target-folder",
  ]);
  expect(orphanCtx.expandNode).toHaveBeenCalledWith("target-folder");
  expect(orphanCtx.selectExplorerDocument).toHaveBeenCalledWith(
    "copied-doc",
    "target-folder",
  );

  const placedCtx = setupActions({
    loadDocumentSummary: async () =>
      makeSummary({ containerId: "folder-1", id: "placed-doc" }),
    nodes: [
      {
        effectiveAccessLevel: "admin",
        id: "folder-1",
        kind: "container",
        name: "Team Folder",
        organizationId: "org-team",
        parentId: null,
        syncState: syncedContainerDocumentObjectSyncState,
      },
    ],
  });
  await act(() => placedCtx.actions().copyDocument("placed-doc", "folder-1"));
  expect(placedCtx.copyDocumentToContainer).toHaveBeenCalledWith({
    allowCrossOrganizationCopy: false,
    sourceLocalId: "placed-doc",
    targetContainerId: "folder-1",
  });
});

test("discardLocalDocument routes local-only and orphaned documents to the matching SDK method and navigates off deleted selection", async () => {
  const localOnlyCtx = setupActions({
    loadDocumentSummary: async () =>
      makeSummary({ containerId: "folder-1", documentId: null }),
    selectedDocumentId: "local-doc-1",
  });
  expect(
    await act(() => localOnlyCtx.actions().discardLocalDocument("local-doc-1")),
  ).toBe(true);
  expect(localOnlyCtx.discardLocalOnlyDocument).toHaveBeenCalledWith(
    "local-doc-1",
  );
  expect(localOnlyCtx.selectExplorerItem).toHaveBeenCalledWith("folder-1");
  expect(localOnlyCtx.reportBackgroundError).not.toHaveBeenCalled();

  const orphanCtx = setupActions({
    loadDocumentSummary: async () =>
      makeSummary({ containerId: null, documentId: "remote-1" }),
    selectedDocumentId: "orphan-1",
  });
  expect(
    await act(() => orphanCtx.actions().discardLocalDocument("orphan-1")),
  ).toBe(true);
  expect(orphanCtx.discardOrphanedDocument).toHaveBeenCalledWith("orphan-1");
  expect(orphanCtx.selectExplorerItem).toHaveBeenCalledWith(
    EXPLORER_ORPHANED_DOCUMENTS_ID,
  );
});

test("discardLocalDocument and discardBlockedContainerCreate surface background errors on refusal and failure", async () => {
  const refusedDoc = setupActions({
    discardOrphanedDocument: async () => false,
    loadDocumentSummary: async () =>
      makeSummary({ containerId: null, documentId: "remote-1" }),
  });
  expect(
    await act(() => refusedDoc.actions().discardLocalDocument("orphan-1")),
  ).toBe(false);
  expect(refusedDoc.reportBackgroundError).toHaveBeenCalledWith(
    EXPLORER_LABELS.writeQueueDiscardRefusedStatus,
  );

  const failedDoc = setupActions({
    discardOrphanedDocument: async () => {
      throw new Error("sqlite busy");
    },
    loadDocumentSummary: async () =>
      makeSummary({ containerId: null, documentId: "remote-1" }),
  });
  expect(
    await act(() => failedDoc.actions().discardLocalDocument("orphan-1")),
  ).toBe(false);
  expect(failedDoc.logError).toHaveBeenCalledTimes(1);
  expect(failedDoc.reportBackgroundError).toHaveBeenCalledWith(
    EXPLORER_LABELS.writeQueueDiscardFailedStatus,
  );

  const refusedFolder = setupActions({
    discardBlockedContainerCreate: async () => false,
  });
  expect(
    await act(() =>
      refusedFolder.actions().discardBlockedContainerCreate("folder-bad"),
    ),
  ).toBe(false);
  expect(refusedFolder.reportBackgroundError).toHaveBeenCalledWith(
    EXPLORER_LABELS.writeQueueDiscardRefusedStatus,
  );

  const failedFolder = setupActions({
    discardBlockedContainerCreate: async () => {
      throw new Error("disk error");
    },
  });
  expect(
    await act(() =>
      failedFolder.actions().discardBlockedContainerCreate("folder-bad"),
    ),
  ).toBe(false);
  expect(failedFolder.reportBackgroundError).toHaveBeenCalledWith(
    EXPLORER_LABELS.writeQueueDiscardFailedStatus,
  );
});

test("cancelDocumentMove, cancelContainerMove, discardDocumentEdits, retryDocumentSync, and navigation helpers execute expected side effects", async () => {
  const cancelContainerMove = mock(async () => true);
  const ctx = setupActions({ cancelContainerMove });

  expect(await act(() => ctx.actions().cancelDocumentMove("doc-1"))).toBe(true);
  expect(ctx.onDocumentLinksChanged).toHaveBeenCalledWith(["folder-1"]);

  expect(await act(() => ctx.actions().cancelContainerMove("folder-2"))).toBe(
    true,
  );
  expect(cancelContainerMove).toHaveBeenCalledWith("folder-2");

  // Unregistered document on fresh domain scope refuses discard cleanly and
  // reports a user-facing background status.
  expect(
    await act(() => ctx.actions().discardDocumentEdits("doc-1", "remote-1")),
  ).toBe(false);
  expect(ctx.reportBackgroundError).toHaveBeenCalledWith(
    EXPLORER_LABELS.writeQueueDiscardRefusedStatus,
  );

  await act(() => ctx.actions().retryDocumentSync("doc-1"));
  expect(ctx.retryPendingWriteItem).toHaveBeenCalledWith({
    localId: "doc-1",
    namespace: null,
    objectKind: "document",
  });

  ctx.actions().openTwoFactorSettings();
  ctx.actions().openBillingSettings();
  ctx.actions().openRecovery();
  expect(ctx.openMiniApp).toHaveBeenCalledWith({
    appId: "identity-manager",
    pathSegments: ["two-factor"],
  });
  expect(ctx.openMiniApp).toHaveBeenCalledWith({
    appId: "org-manager",
    pathSegments: ["billing"],
  });
  expect(ctx.selectExplorerItem).toHaveBeenCalledWith(
    EXPLORER_ORPHANED_DOCUMENTS_ID,
  );
});

test("retryDocumentSync logs and surfaces background error when retry fails", async () => {
  const ctx = setupActions({
    retryPendingWriteItem: async () => {
      throw new Error("queue unavailable");
    },
  });

  await act(() => ctx.actions().retryDocumentSync("doc-fail"));

  expect(ctx.logError).toHaveBeenCalledTimes(1);
  expect(ctx.reportBackgroundError).toHaveBeenCalledWith(
    EXPLORER_LABELS.writeQueueRetryFailedStatus,
  );
  expect(ctx.bumpDocumentListRevision).toHaveBeenCalledTimes(1);
});

test("discardLocalDocument refuses mismatched expectedKind and missing container callbacks report background errors", async () => {
  const placedCtx = setupActions({
    loadDocumentSummary: async () =>
      makeSummary({ containerId: "folder-1", documentId: "remote-1" }),
  });
  expect(
    await act(() =>
      placedCtx.actions().discardLocalDocument("local-doc-1", "local-copy"),
    ),
  ).toBe(false);
  expect(placedCtx.reportBackgroundError).toHaveBeenCalledWith(
    EXPLORER_LABELS.writeQueueDiscardRefusedStatus,
  );
  expect(placedCtx.discardOrphanedDocument).not.toHaveBeenCalled();

  const missingCallbacksCtx = setupActions();
  expect(
    await act(() => missingCallbacksCtx.actions().cancelContainerMove("c-1")),
  ).toBe(false);
  expect(missingCallbacksCtx.reportBackgroundError).toHaveBeenCalledWith(
    EXPLORER_LABELS.writeQueueCancelMoveFailedStatus,
  );

  expect(
    await act(() =>
      missingCallbacksCtx.actions().discardBlockedContainerCreate("c-2"),
    ),
  ).toBe(false);
  expect(missingCallbacksCtx.reportBackgroundError).toHaveBeenCalledWith(
    EXPLORER_LABELS.writeQueueDiscardFailedStatus,
  );
});
