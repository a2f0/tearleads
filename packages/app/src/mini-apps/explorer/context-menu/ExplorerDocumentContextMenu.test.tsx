import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { EXPLORER_ORPHANED_DOCUMENTS_ID } from "../../../stores/explorer/orphanedDocuments";
import { EXPLORER_LABELS } from "../labels";
import {
  ExplorerDocumentContextMenu,
  type ExplorerDocumentContextMenuProps,
} from "./ExplorerDocumentContextMenu";

afterEach(cleanup);

function renderOrphanMenu(
  overrides: Partial<ExplorerDocumentContextMenuProps> = {},
) {
  const calls: string[] = [];
  const props: ExplorerDocumentContextMenuProps = {
    canCopySelectedDocument: true,
    canDeleteSelectedDocument: false,
    canDiscardSelectedDocument: true,
    canDownloadSelectedDocument: false,
    canEditContextMenuContact: false,
    canLinkSelectedDocument: false,
    canMoveSelectedDocument: true,
    canPurgeSelectedDocument: false,
    closeContextMenu: () => calls.push("close"),
    contextMenu: {
      id: {
        containerId: EXPLORER_ORPHANED_DOCUMENTS_ID,
        kind: "document",
        localId: "orphan-1",
      },
      position: { x: 10, y: 20 },
    },
    contextMenuContactUserId: null,
    deleteDocument: async () => undefined,
    downloadDocument: () => undefined,
    editContact: () => undefined,
    openCopyDocumentModal: (id) => calls.push(`copy:${id}`),
    openDiscardLocalDocumentModal: (id) => calls.push(`discard:${id}`),
    openDocument: (id, containerId) => calls.push(`open:${id}:${containerId}`),
    openDocumentInfoRoute: (id, containerId) =>
      calls.push(`info:${id}:${containerId}`),
    openLinkDocumentModal: () => undefined,
    openMoveDocumentModal: (id) => calls.push(`move:${id}`),
    purgeDocument: async () => undefined,
    ...overrides,
  };
  return { calls, view: render(<ExplorerDocumentContextMenu {...props} />) };
}

test("orphaned document context menu exposes Open, Move to folder, Save a copy, Get Info, and Discard local copy", () => {
  const { calls, view } = renderOrphanMenu();

  fireEvent.click(
    view.getByRole("button", { name: EXPLORER_LABELS.documentOpenAction }),
  );
  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.documentMoveToFolderAction,
    }),
  );
  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.documentSaveCopyAction,
    }),
  );
  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.documentInfoGetInfoAction,
    }),
  );
  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.documentDiscardLocalCopyAction,
    }),
  );

  expect(calls).toEqual([
    "close",
    `open:orphan-1:${EXPLORER_ORPHANED_DOCUMENTS_ID}`,
    "close",
    "move:orphan-1",
    "close",
    "copy:orphan-1",
    "close",
    `info:orphan-1:${EXPLORER_ORPHANED_DOCUMENTS_ID}`,
    "close",
    "discard:orphan-1",
  ]);
});

test("orphaned document context menu omits Move to folder when disabled (e.g. remotely purged)", () => {
  const { view } = renderOrphanMenu({ canMoveSelectedDocument: false });

  expect(
    view.queryByRole("button", {
      name: EXPLORER_LABELS.documentMoveToFolderAction,
    }),
  ).toBeNull();
  expect(
    view.getByRole("button", {
      name: EXPLORER_LABELS.documentSaveCopyAction,
    }),
  ).toBeTruthy();
  expect(
    view.getByRole("button", {
      name: EXPLORER_LABELS.documentDiscardLocalCopyAction,
    }),
  ).toBeTruthy();
});
