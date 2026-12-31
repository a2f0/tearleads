import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import {
  createExplorerModel,
  renderExplorerRoutedChrome,
} from "../../../test/helpers/explorer/explorerRoutedChromeTestUtils";
import { EXPLORER_LABELS } from "./labels";

afterEach(() => cleanup());

// Get Info is a menu-only action (see EXPLORER_CONTAINER_ACTION_LAYOUTS): the
// folder's ⋮ and right-click menus open it, the toolbar does not.
test("folder toolbar leaves Get Info and Search to the folder's menu", async () => {
  const baseModel = createExplorerModel();
  const view = renderExplorerRoutedChrome(
    createExplorerModel({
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
      view.getByRole("button", {
        name: EXPLORER_LABELS.createChildFolderAction,
      }),
    ).toBeTruthy();
  });

  expect(
    view.queryByRole("button", {
      name: EXPLORER_LABELS.documentInfoGetInfoAction,
    }),
  ).toBeNull();
  // Searching a folder happens in its header, so the toolbar offers no
  // hand-off to the Search app.
  expect(view.queryByRole("button", { name: "Search" })).toBeNull();
});

test("contacts container toolbar offers new contact", async () => {
  const createdContacts: Array<[string, string]> = [];
  const view = renderExplorerRoutedChrome(
    createExplorerModel({
      activeContainerHasRules: true,
      openInlineDocument: (containerId, documentKind) => {
        createdContacts.push([containerId, documentKind]);
      },
    }),
  );

  await waitFor(() => {
    expect(
      view.getByRole("button", { name: EXPLORER_LABELS.newContactAction }),
    ).toBeTruthy();
  });

  expect(
    view.queryByRole("button", {
      name: EXPLORER_LABELS.documentInfoGetInfoAction,
    }),
  ).toBeNull();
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

  fireEvent.click(
    view.getByRole("button", { name: EXPLORER_LABELS.newContactAction }),
  );

  expect(createdContacts).toEqual([["contacts-container", "contact"]]);
});

test("document toolbar hides link (not greyed) when it cannot be linked", async () => {
  // The new-note case: an unsynced note (or any not-yet-linkable document)
  // omits Link entirely rather than showing it disabled, while Move — which
  // works on local-only notes — stays visible. No greyed-out button appears.
  const baseModel = createExplorerModel();
  const view = renderExplorerRoutedChrome(
    createExplorerModel({
      canLinkSelectedDocument: false,
      isActiveContactsContainer: false,
      routeState: {
        ...baseModel.routeState,
        route: { view: "selection" },
      },
      selection: {
        ...baseModel.selection,
        activeContainerId: "folder-1",
        selectedDocument: {
          containerId: "folder-1",
          documentId: "document-1",
          id: "note-1",
          title: "Note",
          updatedAt: "2026-07-07T00:00:00.000Z",
        },
      },
    }),
  );

  await waitFor(() => {
    expect(
      view.getByRole("button", { name: EXPLORER_LABELS.documentHistoryAction }),
    ).toBeTruthy();
  });

  expect(
    view.queryByRole("button", {
      name: EXPLORER_LABELS.documentLinkAction,
    }),
  ).toBeNull();
  expect(
    view.getByRole("button", { name: EXPLORER_LABELS.documentMoveAction }),
  ).toBeTruthy();
});

test("document toolbar hides move (not greyed) when it cannot be moved", async () => {
  const baseModel = createExplorerModel();
  const view = renderExplorerRoutedChrome(
    createExplorerModel({
      canMoveSelectedDocument: false,
      isActiveContactsContainer: false,
      routeState: {
        ...baseModel.routeState,
        route: { view: "selection" },
      },
      selection: {
        ...baseModel.selection,
        activeContainerId: "contacts-container",
        selectedDocument: {
          containerId: "contacts-container",
          documentId: "contact-document-1",
          id: "contact-1",
          title: "Contact",
          updatedAt: "2026-07-07T00:00:00.000Z",
        },
      },
    }),
  );

  await waitFor(() => {
    expect(
      view.getByRole("button", { name: EXPLORER_LABELS.documentHistoryAction }),
    ).toBeTruthy();
  });

  expect(
    view.getByRole("button", { name: EXPLORER_LABELS.documentLinkAction }),
  ).toBeTruthy();
  expect(
    view.queryByRole("button", {
      name: EXPLORER_LABELS.documentMoveAction,
    }),
  ).toBeNull();
});

// The pending-selection window: clicking a document row routes to
// "document-selection" synchronously, but selectedDocument stays undefined until
// its summary async-loads. The toolbar must still show the document's History
// (sourced from the route) so the bar never empties mid-selection — the "toolbar
// collapses when selecting a contact" report.
test("document toolbar keeps history before the summary loads", async () => {
  const openedHistory: Array<[string, string]> = [];
  const baseModel = createExplorerModel();
  const view = renderExplorerRoutedChrome(
    createExplorerModel({
      // Link/Move are unavailable during the pending window: the summary has
      // not loaded, so no targets are known yet.
      canLinkSelectedDocument: false,
      canMoveSelectedDocument: false,
      isActiveContactsContainer: false,
      routeState: {
        ...baseModel.routeState,
        route: {
          containerId: "folder-1",
          localId: "contact-1",
          view: "document-selection",
        },
        openDocumentHistoryRoute: (localId, containerId) => {
          openedHistory.push([localId, containerId]);
        },
      },
      selection: {
        ...baseModel.selection,
        activeContainerId: "folder-1",
        // Summary not yet merged into documentSummaries.
        selectedDocument: undefined,
      },
    }),
  );

  const history = await view.findByRole("button", {
    name: EXPLORER_LABELS.documentHistoryAction,
  });
  // Enabled because the ids come from the route, not the unloaded summary.
  expect((history as HTMLButtonElement).disabled).toBe(false);
  // Get Info is reached from the document's menu, not the toolbar.
  expect(
    view.queryByRole("button", {
      name: EXPLORER_LABELS.documentInfoGetInfoAction,
    }),
  ).toBeNull();
  // Container actions are suppressed once we have routed into a document.
  expect(
    view.queryByRole("button", {
      name: EXPLORER_LABELS.createChildFolderAction,
    }),
  ).toBeNull();
  expect(
    view.queryByRole("button", { name: EXPLORER_LABELS.newContactAction }),
  ).toBeNull();

  fireEvent.click(history);

  expect(openedHistory).toEqual([["contact-1", "folder-1"]]);
});

test("document-info back action returns to the document", async () => {
  const selectedDocuments: Array<[string, string]> = [];
  const baseModel = createExplorerModel();
  const view = renderExplorerRoutedChrome(
    createExplorerModel({
      routeState: {
        ...baseModel.routeState,
        route: {
          containerId: "contacts-container",
          localId: "you-contact",
          view: "document-info",
        },
      },
      selectDocumentProjection: (localId, containerId) => {
        selectedDocuments.push([localId, containerId]);
      },
    }),
  );

  await waitFor(() => {
    expect(
      view.getByRole("button", {
        name: EXPLORER_LABELS.documentInfoBackAction,
      }),
    ).toBeTruthy();
  });

  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.documentInfoBackAction,
    }),
  );

  expect(selectedDocuments).toEqual([["you-contact", "contacts-container"]]);
});

test("the History toolbar action opens the selected document's history", async () => {
  const openedHistory: Array<[string, string]> = [];
  const baseModel = createExplorerModel();
  const view = renderExplorerRoutedChrome(
    createExplorerModel({
      isActiveContactsContainer: false,
      routeState: {
        ...baseModel.routeState,
        route: {
          containerId: "folder-1",
          localId: "note-1",
          view: "document-selection",
        },
        openDocumentHistoryRoute: (localId, containerId) => {
          openedHistory.push([localId, containerId]);
        },
      },
      selection: {
        ...baseModel.selection,
        activeContainerId: "folder-1",
        selectedDocument: undefined,
      },
    }),
  );

  const history = await view.findByRole("button", {
    name: EXPLORER_LABELS.documentHistoryAction,
  });
  // Enabled from the route alone, before the summary loads.
  expect((history as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(history);

  expect(openedHistory).toEqual([["note-1", "folder-1"]]);
});

test("the history route hides the document toolbar and backs out to the document", async () => {
  const selectedDocuments: Array<[string, string]> = [];
  const baseModel = createExplorerModel();
  const view = renderExplorerRoutedChrome(
    createExplorerModel({
      routeState: {
        ...baseModel.routeState,
        route: {
          containerId: "folder-1",
          localId: "note-1",
          view: "document-history",
        },
      },
      selectDocumentProjection: (localId, containerId) => {
        selectedDocuments.push([localId, containerId]);
      },
    }),
  );

  fireEvent.click(
    await view.findByRole("button", {
      name: EXPLORER_LABELS.documentHistoryBackAction,
    }),
  );

  expect(selectedDocuments).toEqual([["note-1", "folder-1"]]);
  expect(
    view.queryByRole("button", { name: EXPLORER_LABELS.documentHistoryAction }),
  ).toBeNull();
  expect(
    view.queryByRole("button", {
      name: EXPLORER_LABELS.documentInfoGetInfoAction,
    }),
  ).toBeNull();
});

test("the Sync toolbar action opens the Explorer diagnostics hub", async () => {
  const openedSyncLanes: number[] = [];
  const baseModel = createExplorerModel();
  const view = renderExplorerRoutedChrome(
    createExplorerModel({
      routeState: {
        ...baseModel.routeState,
        openSyncLanesRoute: () => openedSyncLanes.push(1),
      },
    }),
  );

  // The Sync action is a persistent entry point: it registers on every route
  // outside the hub's own Sync tab, independent of any container/document
  // selection.
  const syncButton = await view.findByRole("button", {
    name: EXPLORER_LABELS.syncSectionsAction,
  });

  fireEvent.click(syncButton);

  expect(openedSyncLanes).toEqual([1]);
});

test("the Outgoing route returns to Explorer", async () => {
  const returned: number[] = [];
  const baseModel = createExplorerModel();
  const view = renderExplorerRoutedChrome(
    createExplorerModel({
      routeState: {
        ...baseModel.routeState,
        route: { view: "outgoing" },
        showSelectionRoute: () => returned.push(1),
      },
    }),
  );

  const backButton = await view.findByRole("button", {
    name: EXPLORER_LABELS.syncLanesBackAction,
  });
  fireEvent.click(backButton);

  expect(returned).toEqual([1]);
});

test("the Sync tab swaps the Sync entry point for a Blob Browser switch", async () => {
  const openedBlobBrowser: number[] = [];
  const baseModel = createExplorerModel();
  const view = renderExplorerRoutedChrome(
    createExplorerModel({
      routeState: {
        ...baseModel.routeState,
        openBlobBrowserRoute: () => openedBlobBrowser.push(1),
        route: { view: "sync-lanes" },
      },
    }),
  );

  // On the Sync tab the mirror action appears...
  const blobBrowserButton = await view.findByRole("button", {
    name: EXPLORER_LABELS.blobBrowserAction,
  });
  // ...and the persistent Sync entry point steps aside (the tab bar is already
  // there), so it is not duplicated in the toolbar.
  expect(
    view.queryByRole("button", { name: EXPLORER_LABELS.syncSectionsAction }),
  ).toBeNull();

  fireEvent.click(blobBrowserButton);

  expect(openedBlobBrowser).toEqual([1]);
});
