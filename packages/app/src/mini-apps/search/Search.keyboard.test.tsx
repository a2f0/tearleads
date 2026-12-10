import { afterEach, expect, test } from "bun:test";
import { RoutedPane, WindowStateProvider } from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { AppNavigationTestProvider } from "../../../test/helpers/appNavigationTestProvider";
import {
  createMiniApps,
  EmptyMiniApp,
} from "../../../test/helpers/miniAppBusFixtures";
import {
  createSearchShellFixture,
  installBrowserHistoryHarness,
  renderRoutedSearchShell,
} from "../../../test/helpers/searchHistoryRestoreTestUtils";
import { MiniAppBusProvider, useMiniAppMessage } from "../shared/bus/bus";
import { Search } from "./Search";

const SEARCH_ITEM_VIEW_STORAGE_KEY = "tearleads.search:item-view";
const activeSpies: Array<{ mockRestore: () => void }> = [];
const originalClientWidthDescriptor = Object.getOwnPropertyDescriptor(
  globalThis.HTMLElement?.prototype ?? {},
  "clientWidth",
);

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem(SEARCH_ITEM_VIEW_STORAGE_KEY);
  if (originalClientWidthDescriptor) {
    Object.defineProperty(
      HTMLElement.prototype,
      "clientWidth",
      originalClientWidthDescriptor,
    );
  } else {
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  }
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
});

type SearchShellView = ReturnType<typeof renderRoutedSearchShell>;

async function waitForTwoMatches(
  view: SearchShellView,
): Promise<[HTMLButtonElement, HTMLButtonElement]> {
  const rows = await waitFor(() => {
    const buttons = view.container.querySelectorAll<HTMLButtonElement>(
      "[data-document-local-id]",
    );
    if (buttons.length < 2) {
      throw new Error("Expected two search matches.");
    }
    return Array.from(buttons);
  });
  const [first, second] = rows;
  if (!first || !second) {
    throw new Error("Expected first and second search items.");
  }
  return [first, second];
}

test("ArrowDown and ArrowUp move between the Search box and result rows", async () => {
  const history = installBrowserHistoryHarness("/app/search");
  const { database, sdk } = await createSearchShellFixture(
    "search-keyboard-rows",
    activeSpies,
  );
  let view: SearchShellView | null = null;
  try {
    view = renderRoutedSearchShell();
    const input = view.getByRole("searchbox") as HTMLInputElement;
    // "Q" matches both "Quarterly Roadmap" and "Review Q4 budget plan".
    fireEvent.change(input, { target: { value: "Q" } });
    const [firstRow, secondRow] = await waitForTwoMatches(view);

    input.focus();
    expect(fireEvent.keyDown(input, { key: "ArrowDown" })).toBe(false);
    expect(document.activeElement).toBe(firstRow);

    expect(fireEvent.keyDown(firstRow, { key: "ArrowDown" })).toBe(false);
    expect(document.activeElement).toBe(secondRow);

    expect(fireEvent.keyDown(secondRow, { key: "ArrowUp" })).toBe(false);
    expect(document.activeElement).toBe(firstRow);

    expect(fireEvent.keyDown(firstRow, { key: "ArrowUp" })).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(1);

    // Holding ArrowUp from the second row runs up into the box in one hold,
    // and the rest of the hold is default-prevented so the browser cannot
    // move the caret to the start of the query.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(firstRow, { key: "ArrowDown" });
    expect(document.activeElement).toBe(secondRow);
    fireEvent.keyDown(secondRow, { key: "ArrowUp" });
    expect(document.activeElement).toBe(firstRow);
    fireEvent.keyDown(firstRow, { key: "ArrowUp", repeat: true });
    expect(document.activeElement).toBe(input);
    expect(fireEvent.keyDown(input, { key: "ArrowUp", repeat: true })).toBe(
      false,
    );
  } finally {
    view?.unmount();
    sdk.dispose();
    database.close();
    history.restore();
  }
});

test("ArrowDown and ArrowUp move between the Search box and result grid tiles", async () => {
  // happy-dom has no layout, so give the virtual frame enough width for a multi-column row.
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 390,
  });
  globalThis.localStorage.setItem(SEARCH_ITEM_VIEW_STORAGE_KEY, "grid");
  const history = installBrowserHistoryHarness("/app/search");
  const { database, sdk } = await createSearchShellFixture(
    "search-keyboard-grid",
    activeSpies,
  );
  let view: SearchShellView | null = null;
  try {
    view = renderRoutedSearchShell();
    const input = view.getByRole("searchbox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Q" } });
    const [firstTile, secondTile] = await waitForTwoMatches(view);
    expect(
      view.container.querySelector('[data-item-view="grid"]'),
    ).toBeTruthy();

    input.focus();
    expect(fireEvent.keyDown(input, { key: "ArrowDown" })).toBe(false);
    expect(document.activeElement).toBe(firstTile);

    expect(fireEvent.keyDown(firstTile, { key: "ArrowRight" })).toBe(false);
    expect(document.activeElement).toBe(secondTile);

    expect(fireEvent.keyDown(secondTile, { key: "ArrowUp" })).toBe(false);
    expect(document.activeElement).toBe(input);
  } finally {
    view?.unmount();
    sdk.dispose();
    database.close();
    history.restore();
  }
});

test("pressing Enter on a folder search result sends Explorer a focus-container-contents bus message", async () => {
  const history = installBrowserHistoryHarness("/app/search");
  const { database, sdk } = await createSearchShellFixture(
    "search-keyboard-folder-bus",
    activeSpies,
  );
  const receivedFocusMessages: string[] = [];

  function ExplorerBusReceiver() {
    useMiniAppMessage("explorer", (message) => {
      if (message.type === "focus-container-contents") {
        receivedFocusMessages.push(message.containerId);
      }
    });
    return <div>Explorer Receiver</div>;
  }

  let view: ReturnType<typeof render> | null = null;
  try {
    const apps = {
      ...createMiniApps(EmptyMiniApp),
      explorer: {
        createComponent: () => ExplorerBusReceiver,
        title: "Explorer",
      },
      search: {
        createComponent: () => Search,
        title: "Search",
      },
    };
    view = render(
      <WindowStateProvider>
        <AppNavigationTestProvider
          launcher={{ apps, homeAppId: "search" }}
          mode="routed"
        >
          <MiniAppBusProvider>
            <RoutedPane menuIcon={<span>M</span>} />
          </MiniAppBusProvider>
        </AppNavigationTestProvider>
      </WindowStateProvider>,
    );

    const input = view.getByRole("searchbox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Work" } });

    const workFolderButton = await waitFor(() => {
      const button = view?.container.querySelector<HTMLButtonElement>(
        '[data-container-id="folder-work"]',
      );
      if (!button) {
        throw new Error("Expected Work folder search result.");
      }
      return button;
    });

    workFolderButton.focus();
    fireEvent.keyDown(workFolderButton, { key: "Enter" });

    await waitFor(() => {
      expect(view?.getByText("Explorer Receiver")).toBeTruthy();
      expect(receivedFocusMessages).toEqual(["folder-work"]);
    });
    expect(window.location.pathname).toBe("/app/explorer/items/folder-work");
  } finally {
    view?.unmount();
    sdk.dispose();
    database.close();
    history.restore();
  }
});

test("opening a document search result sends Explorer an open-document-find bus message with the query", async () => {
  const history = installBrowserHistoryHarness("/app/search");
  const { database, sdk } = await createSearchShellFixture(
    "search-keyboard-document-find-bus",
    activeSpies,
  );
  const receivedFindMessages: Array<{ localId: string; query: string }> = [];

  function ExplorerFindReceiver() {
    useMiniAppMessage("explorer", (message) => {
      if (message.type === "open-document-find") {
        receivedFindMessages.push({
          localId: message.localId,
          query: message.query,
        });
      }
    });
    return <div>Explorer Find Receiver</div>;
  }

  let view: ReturnType<typeof render> | null = null;
  try {
    const apps = {
      ...createMiniApps(EmptyMiniApp),
      explorer: {
        createComponent: () => ExplorerFindReceiver,
        title: "Explorer",
      },
      search: {
        createComponent: () => Search,
        title: "Search",
      },
    };
    view = render(
      <WindowStateProvider>
        <AppNavigationTestProvider
          launcher={{ apps, homeAppId: "search" }}
          mode="routed"
        >
          <MiniAppBusProvider>
            <RoutedPane menuIcon={<span>M</span>} />
          </MiniAppBusProvider>
        </AppNavigationTestProvider>
      </WindowStateProvider>,
    );

    const input = view.getByRole("searchbox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Roadmap" } });

    const docButton = await waitFor(() => {
      const button = view?.container.querySelector<HTMLButtonElement>(
        "[data-document-local-id]",
      );
      if (!button) {
        throw new Error("Expected matching document result.");
      }
      return button;
    });
    const expectedLocalId =
      docButton.getAttribute("data-document-local-id") ?? "";
    expect(expectedLocalId.length).toBeGreaterThan(0);

    fireEvent.click(docButton);

    await waitFor(() => {
      expect(view?.getByText("Explorer Find Receiver")).toBeTruthy();
      expect(receivedFindMessages).toEqual([
        { localId: expectedLocalId, query: "Roadmap" },
      ]);
    });
  } finally {
    view?.unmount();
    sdk.dispose();
    database.close();
    history.restore();
  }
});
