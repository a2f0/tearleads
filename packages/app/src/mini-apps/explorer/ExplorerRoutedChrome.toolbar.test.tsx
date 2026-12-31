import { afterEach, expect, test } from "bun:test";
import { useWindowTitleBarAction } from "@tearleads/windowing";
import { cleanup, type RenderResult, waitFor } from "@testing-library/react";
import { useMemo } from "react";
import {
  createExplorerModel,
  renderExplorerRoutedChrome,
} from "../../../test/helpers/explorer/explorerRoutedChromeTestUtils";
import { EXPLORER_ORPHANED_DOCUMENTS_ID } from "../../stores/explorer/orphanedDocuments";
import { EXPLORER_LABELS } from "./labels";

afterEach(() => cleanup());

function DocumentTypeToolbarActionProbe() {
  const action = useMemo(
    () => ({
      icon: <span aria-hidden />,
      id: "document-type-edit",
      label: "Edit",
      onClick: () => undefined,
      priority: 100,
    }),
    [],
  );
  useWindowTitleBarAction(action);
  return null;
}

function toolbarLabels(view: RenderResult): Array<string | null> {
  return view
    .getAllByRole("button")
    .map((button) => button.getAttribute("aria-label"));
}

// The container toolbar's unavailable-action policy: a system folder (one with
// rules) hides what it forbids, an ordinary folder greys it while permissions
// load so the toolbar does not pop in.
test("system container toolbar hides forbidden actions instead of disabling them", async () => {
  const baseModel = createExplorerModel();
  const view = renderExplorerRoutedChrome(
    createExplorerModel({
      activeContainerHasRules: true,
      canCreateChildInActiveContainer: false,
      canCreateStructuredDocumentInActiveContainer: false,
      canUploadToActiveContainer: false,
      isActiveContactsContainer: false,
      selection: {
        ...baseModel.selection,
        activeContainerId: "trash-container",
        selectedDocument: undefined,
      },
    }),
  );

  // The item view switch proves the toolbar registered.
  await waitFor(() => {
    expect(
      view.getByRole("button", {
        name: EXPLORER_LABELS.itemViewSwitchToLargeRows,
      }),
    ).toBeTruthy();
  });

  expect(toolbarLabels(view)).toEqual([
    EXPLORER_LABELS.itemViewSwitchToLargeRows,
    EXPLORER_LABELS.syncSectionsAction,
  ]);
});

test("ordinary container toolbar greys unavailable actions while keeping them", async () => {
  const baseModel = createExplorerModel();
  const view = renderExplorerRoutedChrome(
    createExplorerModel({
      activeContainerHasRules: false,
      canCreateChildInActiveContainer: false,
      canCreateStructuredDocumentInActiveContainer: false,
      canUploadToActiveContainer: false,
      isActiveContactsContainer: false,
      selection: {
        ...baseModel.selection,
        activeContainerId: "folder-1",
        selectedDocument: undefined,
      },
    }),
  );

  await waitFor(() => {
    expect(
      view.getByRole("button", { name: EXPLORER_LABELS.uploadAction }),
    ).toBeTruthy();
  });

  for (const label of [
    EXPLORER_LABELS.newStructuredDocumentAction,
    EXPLORER_LABELS.uploadAction,
    EXPLORER_LABELS.createChildFolderAction,
  ]) {
    expect(
      (view.getByRole("button", { name: label }) as HTMLButtonElement).disabled,
    ).toBe(true);
  }
  expect(
    view.queryByRole("button", { name: EXPLORER_LABELS.newContactAction }),
  ).toBeNull();
});

test("contacts toolbar hides New Contact when the folder forbids it", async () => {
  const view = renderExplorerRoutedChrome(
    createExplorerModel({
      activeContainerHasRules: true,
      canCreateContactInActiveContainer: false,
    }),
  );

  await waitFor(() => {
    expect(
      view.getByRole("button", {
        name: EXPLORER_LABELS.itemViewSwitchToLargeRows,
      }),
    ).toBeTruthy();
  });

  expect(
    view.queryByRole("button", { name: EXPLORER_LABELS.newContactAction }),
  ).toBeNull();
});

test("recovery collection does not register container toolbar actions", async () => {
  const baseModel = createExplorerModel();
  const view = renderExplorerRoutedChrome(
    createExplorerModel({
      isActiveContactsContainer: false,
      selection: {
        ...baseModel.selection,
        activeContainerId: EXPLORER_ORPHANED_DOCUMENTS_ID,
        selectedDocument: undefined,
      },
    }),
  );

  await waitFor(() =>
    expect(view.getByRole("toolbar").getAttribute("aria-label")).toBe(
      "Toolbar",
    ),
  );
  expect(
    view.queryByRole("button", {
      name: EXPLORER_LABELS.createChildFolderAction,
    }),
  ).toBeNull();
  expect(
    view.queryByRole("button", { name: EXPLORER_LABELS.uploadAction }),
  ).toBeNull();
  expect(
    view.queryByRole("button", {
      name: EXPLORER_LABELS.newStructuredDocumentAction,
    }),
  ).toBeNull();
});

// Get Info is a menu-only action, so the document toolbar is the document
// type's own actions between Move and History.
test("document toolbar puts type actions between Move and History", async () => {
  const baseModel = createExplorerModel();
  const view = renderExplorerRoutedChrome(
    createExplorerModel({
      isActiveContactsContainer: false,
      selection: {
        ...baseModel.selection,
        activeContainerId: "folder-1",
        selectedDocument: {
          containerId: "folder-1",
          documentId: "document-1",
          id: "blood-pressure-1",
          title: "Blood Pressure",
          updatedAt: "2026-07-07T00:00:00.000Z",
        },
      },
    }),
    <DocumentTypeToolbarActionProbe />,
  );

  await waitFor(() => {
    expect(view.getByRole("button", { name: "Edit" })).toBeTruthy();
  });

  expect(toolbarLabels(view)).toEqual([
    EXPLORER_LABELS.documentLinkAction,
    EXPLORER_LABELS.documentMoveAction,
    "Edit",
    EXPLORER_LABELS.documentHistoryAction,
    EXPLORER_LABELS.syncSectionsAction,
  ]);
});

// The Blob Browser's toolbar belongs to its list's view switch and a blob's own
// actions; the hub's tab bar already leads to Sync, so the entry point that
// every other route shows steps aside here.
test("the Blob Browser puts no hub navigation on the toolbar", async () => {
  const baseModel = createExplorerModel();
  const view = renderExplorerRoutedChrome(
    createExplorerModel({
      routeState: {
        ...baseModel.routeState,
        route: { blobId: null, storageKey: null, view: "blob-browser" },
      },
    }),
    <DocumentTypeToolbarActionProbe />,
  );

  // The probe's action proves the toolbar registered.
  await waitFor(() => {
    expect(view.getByRole("button", { name: "Edit" })).toBeTruthy();
  });

  expect(
    view.queryByRole("button", { name: EXPLORER_LABELS.syncSectionsAction }),
  ).toBeNull();
  expect(
    view.queryByRole("button", { name: EXPLORER_LABELS.blobBrowserAction }),
  ).toBeNull();
});
