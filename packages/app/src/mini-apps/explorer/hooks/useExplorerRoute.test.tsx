import { afterEach, expect, test } from "bun:test";
import { act, cleanup } from "@testing-library/react";
import {
  clickAndExpectRouteState,
  clickRouteHarnessButton,
  expectRouteHarnessState,
  renderExplorerRouteSelectionHarness,
  spyWindowHistory,
} from "../../../../test/helpers/explorer-hooks/routeTestHarness";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

for (const [name, routeView, pathname] of [
  ["Open Outgoing", "outgoing", "/app/explorer/outgoing"],
  ["Open Incoming", "incoming", "/app/explorer/incoming"],
] as const) {
  test(`${name} updates the routed path`, async () => {
    const view = renderExplorerRouteSelectionHarness("routed");
    await clickAndExpectRouteState(view, name, { pathname, routeView });
  });
}

test("document route sync preserves pending sidebar document selection", async () => {
  const view = renderExplorerRouteSelectionHarness("routed");

  await expectRouteHarnessState(view, { selectedId: "root-container" });
  await clickAndExpectRouteState(view, "Contacts", {
    activeContainer: "contacts-container",
    selectedId: "contacts-container",
  });

  clickRouteHarnessButton(view, "You");
  await act(async () => undefined);

  await expectRouteHarnessState(view, {
    activeContainer: "contacts-container",
    routeView: "document-selection",
    selectedId: "you-contact",
  });
});

async function expectDocumentInfoBackRestoresDocumentSelection(
  mode: "routed" | "windowed",
) {
  const view = renderExplorerRouteSelectionHarness(mode);

  await expectRouteHarnessState(view, { selectedId: "root-container" });
  await clickAndExpectRouteState(view, "Contacts", {
    selectedId: "contacts-container",
  });
  await clickAndExpectRouteState(view, "You Info", {
    routeView: "document-info",
    selectedId: "contacts-container",
  });
  await clickAndExpectRouteState(view, "Back To You", {
    activeContainer: "contacts-container",
    routeView: "document-selection",
    selectedId: "you-contact",
  });
}

test("document info back restores the document route in routed mode", async () => {
  await expectDocumentInfoBackRestoresDocumentSelection("routed");
});

test("document info back restores the document route in windowed mode", async () => {
  await expectDocumentInfoBackRestoresDocumentSelection("windowed");
});

test("windowed blob back restores the document that opened the attachment", async () => {
  const view = renderExplorerRouteSelectionHarness("windowed");

  await clickAndExpectRouteState(view, "You", {
    routeView: "document-selection",
    selectedId: "you-contact",
  });
  await clickAndExpectRouteState(view, "Open Front Blob", {
    routeView: "blob-browser",
    storageKey: "front-storage-key",
  });
  await clickAndExpectRouteState(view, "Blob Back", {
    activeContainer: "contacts-container",
    routeView: "document-selection",
    selectedId: "you-contact",
  });
});

test("routed direct blob link falls back without creating a history loop", async () => {
  const view = renderExplorerRouteSelectionHarness(
    "routed",
    "/app/explorer/blobs/storage/front-storage-key",
  );

  await expectRouteHarnessState(view, {
    routeView: "blob-browser",
    storageKey: "front-storage-key",
  });
  await clickAndExpectRouteState(view, "Blob Back", {
    pathname: "/app/explorer/blobs",
    storageKey: "",
  });
  await clickAndExpectRouteState(view, "Blob Back", {
    pathname: "/app/explorer",
    routeView: "selection",
  });
});

test("creating a document replaces the blank document-type picker", async () => {
  const view = renderExplorerRouteSelectionHarness("routed");
  const history = spyWindowHistory();

  try {
    await clickAndExpectRouteState(view, "New Document", {
      pathname: "/app/explorer/containers/contacts-container/new",
      routeView: "new-structured-document",
    });
    await clickAndExpectRouteState(view, "Create Document", {
      routeView: "selection",
      selectedId: "new-document",
    });

    // Only opening the picker pushed; the document took the picker's place.
    expect(history.pushedUrls).toEqual([
      "/app/explorer/containers/contacts-container/new",
    ]);
    expect(history.replacedUrls.at(-1)).toBe(
      "/app/explorer/items/new-document",
    );
  } finally {
    history.restore();
  }
});

test("creating a document outside the picker pushes", async () => {
  const view = renderExplorerRouteSelectionHarness("routed");
  const history = spyWindowHistory();

  try {
    // The Explorer's "New Contact" shortcut skips the picker, so there is no
    // transient entry to prune and the new document pushes as usual.
    await clickAndExpectRouteState(view, "Create Document", {
      selectedId: "new-document",
    });
    expect(history.pushedUrls).toEqual(["/app/explorer/items/new-document"]);
  } finally {
    history.restore();
  }
});

test("an abandoned blob visit cannot leak its origin into a later deep link", async () => {
  const view = renderExplorerRouteSelectionHarness("routed");

  await clickAndExpectRouteState(view, "You", {
    routeView: "document-selection",
  });
  await clickAndExpectRouteState(view, "Open Front Blob", {
    routeView: "blob-browser",
  });
  await clickAndExpectRouteState(view, "Contacts", {
    routeView: "selection",
    selectedId: "contacts-container",
  });
  await clickAndExpectRouteState(view, "External Blob Route", {
    storageKey: "external-storage-key",
  });
  await clickAndExpectRouteState(view, "Blob Back", {
    routeView: "blob-browser",
    storageKey: "",
  });
});

test("selecting the folder that shows its contents leaves them open", async () => {
  // The folder's own menu selects it, as do a rename and a deletion there.
  const pathname = "/app/explorer/containers/contacts-container/contents";
  const view = renderExplorerRouteSelectionHarness("routed", pathname);
  await expectRouteHarnessState(view, { selectedId: "contacts-container" });
  const history = spyWindowHistory();
  try {
    await clickAndExpectRouteState(view, "Contacts", {
      pathname,
      selectedId: "contacts-container",
    });
    expect(history.pushedUrls).toEqual([]);
  } finally {
    history.restore();
  }
});

test.each(["root-container/contents", "contacts-container/rows/row-1"])(
  "selecting a folder from %s opens the folder",
  async (place) => {
    const view = renderExplorerRouteSelectionHarness(
      "routed",
      `/app/explorer/containers/${place}`,
    );
    await clickAndExpectRouteState(view, "Contacts", {
      pathname: "/app/explorer/items/contacts-container",
      selectedId: "contacts-container",
    });
  },
);

test("a document that is gone leads from a folder's contents to the folder", async () => {
  const view = renderExplorerRouteSelectionHarness(
    "routed",
    "/app/explorer/containers/contacts-container/contents",
  );
  await expectRouteHarnessState(view, { selectedId: "contacts-container" });
  await clickAndExpectRouteState(view, "Missing Document", {
    pathname: "/app/explorer/items/contacts-container",
    routeView: "selection",
    selectedId: "contacts-container",
  });
});
