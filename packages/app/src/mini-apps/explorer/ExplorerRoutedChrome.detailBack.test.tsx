import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent } from "@testing-library/react";
import {
  expectNoButtons,
  findButton,
  renderExplorerRoutedChrome,
} from "../../../test/helpers/explorer/explorerRoutedChromeTestUtils";
import { EXPLORER_LABELS } from "./labels";
import type { ExplorerRoute, ExplorerRouteNavigationOptions } from "./routes";

afterEach(() => cleanup());

const DOCUMENT_INFO_ROUTE: ExplorerRoute = {
  containerId: "folder-1",
  localId: "blood-pressure-1",
  view: "document-info",
};

// The reported mobile bug: from Explorer -> document -> Get Info, Back pushed
// the document route on top of the info route instead of popping it. The
// document route registers no override, so its Back popped to Get Info again —
// the two alternated forever and the Explorer list was unreachable. Wherever the
// host has history — the routed shell's browser history, or a window's own Back
// stack — the chrome must leave Back alone so each press unwinds one entry.
test("document info leaves Back to host history", async () => {
  const selectedDocuments: string[] = [];
  const view = renderExplorerRoutedChrome(
    {
      routeState: {
        route: DOCUMENT_INFO_ROUTE,
      },
      selectDocumentProjection: (localId) => {
        selectedDocuments.push(localId);
      },
    },
    { historyCanGoBack: true },
  );

  // The persistent Sync action proves the chrome registered; only Back is absent.
  await findButton(view, EXPLORER_LABELS.syncSectionsAction);

  expectNoButtons(view, EXPLORER_LABELS.documentInfoBackAction);
  expect(selectedDocuments).toEqual([]);
});

// The fallback REPLACES the info route rather than pushing the document on top
// of it: pushing would create the one history entry that makes Back alternate
// between the two routes forever.
test("document info with no history replaces itself with the document", async () => {
  const selectedDocuments: Array<
    [string, string, { replace?: boolean | undefined } | undefined]
  > = [];
  const view = renderExplorerRoutedChrome(
    {
      routeState: {
        route: DOCUMENT_INFO_ROUTE,
      },
      selectDocumentProjection: (localId, containerId, options) => {
        selectedDocuments.push([localId, containerId, options]);
      },
    },
    { historyCanGoBack: false },
  );

  fireEvent.click(
    await findButton(view, EXPLORER_LABELS.documentInfoBackAction),
  );

  expect(selectedDocuments).toEqual([
    ["blood-pressure-1", "folder-1", { replace: true }],
  ]);
});

// The diagnostics hub routes are route-backed too, so they stranded routed Back
// the same way: "Back to Explorer" pushed the selection route, whose Back popped
// straight back into the hub.
test("diagnostics hub leaves Back to host history", async () => {
  const returned: Array<{ replace?: boolean | undefined } | undefined> = [];
  const view = renderExplorerRoutedChrome(
    {
      routeState: {
        route: { view: "outgoing" },
        showSelectionRoute: (options) => returned.push(options),
      },
    },
    { historyCanGoBack: true },
  );

  await findButton(view, EXPLORER_LABELS.syncSectionsAction);

  expectNoButtons(view, EXPLORER_LABELS.syncLanesBackAction);
  expect(returned).toEqual([]);
});

test("diagnostics hub with no history replaces itself with the list", async () => {
  const returned: Array<{ replace?: boolean | undefined } | undefined> = [];
  const view = renderExplorerRoutedChrome(
    {
      routeState: {
        route: { view: "outgoing" },
        showSelectionRoute: (options) => returned.push(options),
      },
    },
    { historyCanGoBack: false },
  );

  fireEvent.click(await findButton(view, EXPLORER_LABELS.syncLanesBackAction));

  expect(returned).toEqual([{ replace: true }]);
});

for (const historyCanGoBack of [true, false]) {
  test(`Incoming Back respects host history (history=${historyCanGoBack})`, async () => {
    const returned: Array<{ replace?: boolean | undefined } | undefined> = [];
    const view = renderExplorerRoutedChrome(
      {
        routeState: {
          route: { view: "incoming" },
          showSelectionRoute: (options) => returned.push(options),
        },
      },
      { historyCanGoBack },
    );
    await findButton(view, EXPLORER_LABELS.syncSectionsAction);
    const back = view.queryByRole("button", {
      name: EXPLORER_LABELS.syncLanesBackAction,
    });
    if (historyCanGoBack) expect(back).toBeNull();
    else {
      expect(back).toBeTruthy();
      if (back) fireEvent.click(back);
      expect(returned).toEqual([{ replace: true }]);
    }
  });
}

// An entry opens from the Outgoing table, so its Back lands there and replaces
// the dead-end entry.
test("a write-queue entry with no history returns to Outgoing", async () => {
  const opened: Array<ExplorerRouteNavigationOptions | undefined> = [];
  const view = renderExplorerRoutedChrome(
    {
      routeState: {
        openOutgoingRoute: (options) => opened.push(options),
        route: { entryKey: "document::local-1", view: "write-queue-entry" },
      },
    },
    { historyCanGoBack: false },
  );

  fireEvent.click(await findButton(view, EXPLORER_LABELS.outgoingBackAction));

  expect(opened).toEqual([{ replace: true }]);
});

test("a write-queue entry leaves Back to host history", async () => {
  const opened: Array<ExplorerRouteNavigationOptions | undefined> = [];
  const view = renderExplorerRoutedChrome(
    {
      routeState: {
        openOutgoingRoute: (options) => opened.push(options),
        route: { entryKey: "document::local-1", view: "write-queue-entry" },
      },
    },
    { historyCanGoBack: true },
  );
  await findButton(view, EXPLORER_LABELS.syncSectionsAction);

  expectNoButtons(view, EXPLORER_LABELS.outgoingBackAction);
  expect(opened).toEqual([]);
});

test("an open info row with no history goes back to its table", async () => {
  const closed: string[] = [];
  const selectedDocuments: string[] = [];
  const view = renderExplorerRoutedChrome(
    {
      routeState: {
        infoNavigation: {
          closeInfoRow: () => closed.push("row"),
          openInfoRow: () => undefined,
          place: { rowKey: "slot-1:storage-1", tab: "blobs" },
          selectInfoTab: () => undefined,
        },
        route: DOCUMENT_INFO_ROUTE,
      },
      selectDocumentProjection: (localId) => {
        selectedDocuments.push(localId);
      },
    },
    { historyCanGoBack: false },
  );

  fireEvent.click(
    await findButton(view, EXPLORER_LABELS.infoRowDetailBackAction),
  );
  expect(closed).toEqual(["row"]);
  expect(selectedDocuments).toEqual([]);
});
