import { afterEach, expect, spyOn, test } from "bun:test";
import type {
  ContainerDocumentQueries,
  ContainerNode,
  DocumentSummary,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import * as DocumentTypeRegistry from "../../../../document-types/registry";
import { EXPLORER_LABELS } from "../../labels";
import { ExplorerDocumentDetail } from "../document/ExplorerDocumentDetail";
import type { ExplorerDocumentBannerControls } from "./ExplorerDocumentAttentionBanner";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  cleanup();
});

test("folder_place_changed banner requires explicit confirmation naming the verified path", async () => {
  const stub = {
    App: () => <div data-testid="stub-held-doc" />,
  } as unknown as ReturnType<
    typeof DocumentTypeRegistry.getDocumentTypeDefinition
  >;
  spies.push(
    spyOn(DocumentTypeRegistry, "getDocumentTypeDefinition").mockReturnValue(
      stub,
    ),
  );
  const calls: string[] = [];
  const noop = () => undefined;
  const noopTrue = async () => true;
  const controls: ExplorerDocumentBannerControls = {
    canMove: true,
    canSaveCopy: true,
    openCopyDocumentModal: noop,
    openDiscardLocalDocumentModal: noop,
    openMoveDocumentModal: noop,
    openRestoreDocumentModal: noop,
    openWriteQueueEntryRoute: noop,
    recoveryActions: {
      cancelContainerMove: noopTrue,
      cancelDocumentMove: noopTrue,
      confirmHeldPlace: async ({ heldPath, localId, objectKind }) => {
        calls.push(`${objectKind}:${localId}:${heldPath}`);
        return true;
      },
      copyDocument: async () => null,
      discardBlockedContainerCreate: noopTrue,
      discardDocumentEdits: noopTrue,
      discardLocalDocument: noopTrue,
      openBillingSettings: noop,
      openRecovery: noop,
      openTwoFactorSettings: noop,
      retryDocumentSync: async () => undefined,
    },
  };
  const nodes: ContainerNode[] = [
    {
      effectiveAccessLevel: "admin",
      id: "plans-1",
      name: "Plans",
      organizationId: "org-1",
      parentId: "root-1",
    } as ContainerNode,
  ];
  const heldPlace = {
    containerIds: ["shared-9", "plans-1"],
    containerNames: ["", "Plans"],
    heldPath: "plans-1/shared-9//",
  };
  const selectedDocument: DocumentSummary = {
    containerId: "plans-1",
    documentId: "remote-doc-held",
    documentKind: "note",
    id: "doc-held",
    title: "Diary",
    updatedAt: "2026-04-08T00:00:00.000Z",
  };
  const documentQueries = {
    loadDocumentSyncState: async () => ({
      category: "sync-problem" as const,
      heldPlace,
      lastError: null,
      pendingAttachmentBytes: 0,
      pendingAttachmentCount: 0,
      pendingUpdateCount: 1,
      refusalCode: "folder_place_changed" as const,
      status: "blocked" as const,
    }),
    loadOrphanedDocumentSummary: async () => null,
  } as unknown as ContainerDocumentQueries;

  const view = render(
    <ExplorerDocumentDetail
      accessibleOrganizationIds={["org-1"]}
      bannerControls={controls}
      currentOrganizationId="org-1"
      currentSelfContactLocalId={null}
      currentSigningFingerprint={null}
      currentUserId="user-1"
      documentListRevision={0}
      documentQueries={documentQueries}
      initialEditing={false}
      logError={() => undefined}
      nodes={nodes}
      onInitialEditingConsumed={() => undefined}
      online
      onOpenMenu={() => undefined}
      readOnly={false}
      refreshError={null}
      selectedDocument={selectedDocument}
      showHeaderSyncIndicator={false}
    />,
  );

  await waitFor(() =>
    expect(view.getByText("Folder location changed")).toBeTruthy(),
  );
  expect(view.getByText(/Unlisted folder \(shared-9\) \/ Plans/)).toBeTruthy();

  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.writeQueueConfirmPlaceAction,
    }),
  );
  expect(view.getByRole("dialog")).toBeTruthy();
  expect(calls).toEqual([]);

  const dialogButtons = view.getAllByRole("button", {
    name: EXPLORER_LABELS.writeQueueConfirmPlaceAction,
  });
  const submitButton = dialogButtons[dialogButtons.length - 1];
  if (!submitButton) throw new Error("expected confirmation submit button");
  fireEvent.click(submitButton);
  expect(calls).toEqual(["document:doc-held:plans-1/shared-9//"]);
});
