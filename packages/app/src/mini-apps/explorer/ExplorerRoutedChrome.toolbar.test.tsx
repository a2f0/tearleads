import { afterEach, expect, test } from "bun:test";
import { useWindowTitleBarAction } from "@tearleads/windowing";
import { cleanup, type RenderResult, waitFor } from "@testing-library/react";
import { useMemo } from "react";
import {
  expectNoButtons,
  findButton,
  renderExplorerRoutedChrome,
  selectDocumentIn,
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

const NO_CONTAINER_ACTIONS = {
  canCreateChildInActiveContainer: false,
  canCreateStructuredDocumentInActiveContainer: false,
  canUploadToActiveContainer: false,
  isActiveContactsContainer: false,
};

// The container toolbar's unavailable-action policy: a system folder (one with
// rules) hides what it forbids, an ordinary folder greys it while permissions
// load so the toolbar does not pop in.
test("system container toolbar hides forbidden actions instead of disabling them", async () => {
  const view = renderExplorerRoutedChrome({
    ...NO_CONTAINER_ACTIONS,
    activeContainerHasRules: true,
    selection: { activeContainerId: "trash-container" },
  });

  // The item view switch proves the toolbar registered.
  await findButton(view, EXPLORER_LABELS.itemViewSwitchToLargeRows);

  expect(toolbarLabels(view)).toEqual([
    EXPLORER_LABELS.itemViewSwitchToLargeRows,
    EXPLORER_LABELS.syncSectionsAction,
  ]);
});

test("ordinary container toolbar greys unavailable actions while keeping them", async () => {
  const view = renderExplorerRoutedChrome({
    ...NO_CONTAINER_ACTIONS,
    activeContainerHasRules: false,
    selection: { activeContainerId: "folder-1" },
  });

  for (const label of [
    EXPLORER_LABELS.newStructuredDocumentAction,
    EXPLORER_LABELS.uploadAction,
    EXPLORER_LABELS.createChildFolderAction,
  ]) {
    expect((await findButton(view, label)).disabled).toBe(true);
  }
  expectNoButtons(view, EXPLORER_LABELS.newContactAction);
});

test("contacts toolbar hides New Contact when the folder forbids it", async () => {
  const view = renderExplorerRoutedChrome({
    activeContainerHasRules: true,
    canCreateContactInActiveContainer: false,
  });

  await findButton(view, EXPLORER_LABELS.itemViewSwitchToLargeRows);

  expectNoButtons(view, EXPLORER_LABELS.newContactAction);
});

test("recovery collection does not register container toolbar actions", async () => {
  const view = renderExplorerRoutedChrome({
    isActiveContactsContainer: false,
    selection: { activeContainerId: EXPLORER_ORPHANED_DOCUMENTS_ID },
  });

  await waitFor(() =>
    expect(view.getByRole("toolbar").getAttribute("aria-label")).toBe(
      "Toolbar",
    ),
  );
  expectNoButtons(
    view,
    EXPLORER_LABELS.createChildFolderAction,
    EXPLORER_LABELS.uploadAction,
    EXPLORER_LABELS.newStructuredDocumentAction,
  );
});

// Get Info is a menu-only action, so the document toolbar is the document
// type's own actions between Move and History.
test("document toolbar puts type actions between Move and History", async () => {
  const view = renderExplorerRoutedChrome(
    {
      isActiveContactsContainer: false,
      selection: selectDocumentIn("folder-1", {
        id: "blood-pressure-1",
        title: "Blood Pressure",
      }),
    },
    { siblings: <DocumentTypeToolbarActionProbe /> },
  );

  await findButton(view, "Edit");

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
  const view = renderExplorerRoutedChrome(
    {
      routeState: {
        route: { blobId: null, storageKey: null, view: "blob-browser" },
      },
    },
    { siblings: <DocumentTypeToolbarActionProbe /> },
  );

  // The probe's action proves the toolbar registered.
  await findButton(view, "Edit");

  expectNoButtons(
    view,
    EXPLORER_LABELS.syncSectionsAction,
    EXPLORER_LABELS.blobBrowserAction,
  );
});
