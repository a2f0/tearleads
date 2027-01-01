import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent } from "@testing-library/react";
import {
  expectNoButtons,
  findButton,
  renderExplorerRoutedChrome,
  selectDocumentIn,
} from "../../../test/helpers/explorer/explorerRoutedChromeTestUtils";
import { EXPLORER_LABELS } from "./labels";

afterEach(() => cleanup());

// Get Info is a menu-only action (see EXPLORER_CONTAINER_ACTION_LAYOUTS): the
// folder's ⋮ and right-click menus open it, the toolbar does not.
test("folder toolbar leaves Get Info and Search to the folder's menu", async () => {
  const view = renderExplorerRoutedChrome({
    isActiveContactsContainer: false,
    selection: { activeContainerId: "folder-1" },
  });

  await findButton(view, EXPLORER_LABELS.createChildFolderAction);

  // Searching a folder happens in its header, so the toolbar offers no
  // hand-off to the Search app.
  expectNoButtons(view, EXPLORER_LABELS.documentInfoGetInfoAction, "Search");
});

test("contacts container toolbar offers new contact", async () => {
  const createdContacts: Array<[string, string]> = [];
  const view = renderExplorerRoutedChrome({
    activeContainerHasRules: true,
    openInlineDocument: (containerId, documentKind) => {
      createdContacts.push([containerId, documentKind]);
    },
  });

  const newContact = await findButton(view, EXPLORER_LABELS.newContactAction);
  expectNoButtons(
    view,
    EXPLORER_LABELS.documentInfoGetInfoAction,
    EXPLORER_LABELS.createChildFolderAction,
    EXPLORER_LABELS.uploadAction,
    EXPLORER_LABELS.newStructuredDocumentAction,
  );

  fireEvent.click(newContact);

  expect(createdContacts).toEqual([["contacts-container", "contact"]]);
});

test("document toolbar hides link (not greyed) when it cannot be linked", async () => {
  // The new-note case: an unsynced note (or any not-yet-linkable document)
  // omits Link entirely rather than showing it disabled, while Move — which
  // works on local-only notes — stays visible. No greyed-out button appears.
  const view = renderExplorerRoutedChrome({
    canLinkSelectedDocument: false,
    isActiveContactsContainer: false,
    selection: selectDocumentIn("folder-1"),
  });

  await findButton(view, EXPLORER_LABELS.documentHistoryAction);
  await findButton(view, EXPLORER_LABELS.documentMoveAction);
  expectNoButtons(view, EXPLORER_LABELS.documentLinkAction);
});

test("document toolbar hides move (not greyed) when it cannot be moved", async () => {
  const view = renderExplorerRoutedChrome({
    canMoveSelectedDocument: false,
    isActiveContactsContainer: false,
    selection: selectDocumentIn("contacts-container", {
      documentId: "contact-document-1",
      id: "contact-1",
      title: "Contact",
    }),
  });

  await findButton(view, EXPLORER_LABELS.documentHistoryAction);
  await findButton(view, EXPLORER_LABELS.documentLinkAction);
  expectNoButtons(view, EXPLORER_LABELS.documentMoveAction);
});

// The pending-selection window: clicking a document row routes to
// "document-selection" synchronously, but selectedDocument stays undefined until
// its summary async-loads. The toolbar must still show the document's History
// (sourced from the route) so the bar never empties mid-selection — the "toolbar
// collapses when selecting a contact" report.
test("document toolbar keeps history before the summary loads", async () => {
  const openedHistory: Array<[string, string]> = [];
  const view = renderExplorerRoutedChrome({
    // Link/Move are unavailable during the pending window: the summary has
    // not loaded, so no targets are known yet.
    canLinkSelectedDocument: false,
    canMoveSelectedDocument: false,
    isActiveContactsContainer: false,
    routeState: {
      route: {
        containerId: "folder-1",
        localId: "contact-1",
        view: "document-selection",
      },
      openDocumentHistoryRoute: (localId, containerId) => {
        openedHistory.push([localId, containerId]);
      },
    },
    // Summary not yet merged into documentSummaries.
    selection: { activeContainerId: "folder-1", selectedDocument: undefined },
  });

  const history = await findButton(view, EXPLORER_LABELS.documentHistoryAction);
  // Enabled because the ids come from the route, not the unloaded summary.
  expect(history.disabled).toBe(false);
  expectNoButtons(
    view,
    // Get Info is reached from the document's menu, not the toolbar.
    EXPLORER_LABELS.documentInfoGetInfoAction,
    // Container actions are suppressed once we have routed into a document.
    EXPLORER_LABELS.createChildFolderAction,
    EXPLORER_LABELS.newContactAction,
  );

  fireEvent.click(history);

  expect(openedHistory).toEqual([["contact-1", "folder-1"]]);
});

test("document-info back action returns to the document", async () => {
  const selectedDocuments: Array<[string, string]> = [];
  const view = renderExplorerRoutedChrome({
    routeState: {
      route: {
        containerId: "contacts-container",
        localId: "you-contact",
        view: "document-info",
      },
    },
    selectDocumentProjection: (localId, containerId) => {
      selectedDocuments.push([localId, containerId]);
    },
    selection: selectDocumentIn("contacts-container", { id: "you-contact" }),
  });

  const back = await findButton(view, EXPLORER_LABELS.documentInfoBackAction);
  // The selected document's toolbar steps aside while its info is open.
  expectNoButtons(view, EXPLORER_LABELS.documentHistoryAction);

  fireEvent.click(back);

  expect(selectedDocuments).toEqual([["you-contact", "contacts-container"]]);
});

test("the History toolbar action opens the selected document's history", async () => {
  const openedHistory: Array<[string, string]> = [];
  const view = renderExplorerRoutedChrome({
    isActiveContactsContainer: false,
    routeState: {
      route: {
        containerId: "folder-1",
        localId: "note-1",
        view: "document-selection",
      },
      openDocumentHistoryRoute: (localId, containerId) => {
        openedHistory.push([localId, containerId]);
      },
    },
    selection: { activeContainerId: "folder-1" },
  });

  const history = await findButton(view, EXPLORER_LABELS.documentHistoryAction);
  // Enabled from the route alone, before the summary loads.
  expect(history.disabled).toBe(false);
  fireEvent.click(history);

  expect(openedHistory).toEqual([["note-1", "folder-1"]]);
});

test("the history route hides the document toolbar and backs out to the document", async () => {
  const selectedDocuments: Array<[string, string]> = [];
  const view = renderExplorerRoutedChrome({
    routeState: {
      route: {
        containerId: "folder-1",
        localId: "note-1",
        view: "document-history",
      },
    },
    selectDocumentProjection: (localId, containerId) => {
      selectedDocuments.push([localId, containerId]);
    },
    selection: selectDocumentIn("folder-1"),
  });

  fireEvent.click(
    await findButton(view, EXPLORER_LABELS.documentHistoryBackAction),
  );

  expect(selectedDocuments).toEqual([["note-1", "folder-1"]]);
  expectNoButtons(
    view,
    EXPLORER_LABELS.documentHistoryAction,
    EXPLORER_LABELS.documentInfoGetInfoAction,
  );
});

test("the Sync toolbar action opens the Explorer diagnostics hub", async () => {
  const openedSyncLanes: number[] = [];
  const view = renderExplorerRoutedChrome({
    routeState: { openSyncLanesRoute: () => openedSyncLanes.push(1) },
  });

  // The Sync action is a persistent entry point: it registers on every route
  // outside the hub's own Sync tab, independent of any container/document
  // selection.
  fireEvent.click(await findButton(view, EXPLORER_LABELS.syncSectionsAction));

  expect(openedSyncLanes).toEqual([1]);
});

test("the Outgoing route returns to Explorer", async () => {
  const returned: number[] = [];
  const view = renderExplorerRoutedChrome({
    routeState: {
      route: { view: "outgoing" },
      showSelectionRoute: () => returned.push(1),
    },
  });

  fireEvent.click(await findButton(view, EXPLORER_LABELS.syncLanesBackAction));

  expect(returned).toEqual([1]);
});

test("the Sync tab swaps the Sync entry point for a Blob Browser switch", async () => {
  const openedBlobBrowser: number[] = [];
  const view = renderExplorerRoutedChrome({
    routeState: {
      openBlobBrowserRoute: () => openedBlobBrowser.push(1),
      route: { view: "sync-lanes" },
    },
  });

  // On the Sync tab the mirror action appears...
  const blobBrowser = await findButton(view, EXPLORER_LABELS.blobBrowserAction);
  // ...and the persistent Sync entry point steps aside (the tab bar is already
  // there), so it is not duplicated in the toolbar.
  expectNoButtons(view, EXPLORER_LABELS.syncSectionsAction);

  fireEvent.click(blobBrowser);

  expect(openedBlobBrowser).toEqual([1]);
});
