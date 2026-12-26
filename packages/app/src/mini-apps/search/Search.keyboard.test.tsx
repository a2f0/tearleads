import { afterEach, expect, test } from "bun:test";
import { fireEvent, type RenderResult, waitFor } from "@testing-library/react";
import {
  queryContainerRow,
  withRoutedSearchShell,
} from "../../../test/helpers/search/searchShellHarness";
import { createSpyCleanup } from "../../../test/helpers/search/searchTestHarness";
import { useMiniAppMessage } from "../shared/bus/bus";

const SEARCH_ITEM_VIEW_STORAGE_KEY = "tearleads.search:item-view";
const spies = createSpyCleanup();
const originalClientWidthDescriptor = Object.getOwnPropertyDescriptor(
  globalThis.HTMLElement?.prototype ?? {},
  "clientWidth",
);

afterEach(() => {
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
  spies.reset();
});

async function searchForTwoMatches(
  view: RenderResult,
  query: string,
): Promise<{
  readonly first: HTMLButtonElement;
  readonly input: HTMLInputElement;
  readonly second: HTMLButtonElement;
}> {
  const input = view.getByRole("searchbox") as HTMLInputElement;
  fireEvent.change(input, { target: { value: query } });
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
  return { first, input, second };
}

function expectKeyMovesFocus(
  from: HTMLElement,
  key: string,
  expectedTarget: HTMLElement,
): void {
  expect(fireEvent.keyDown(from, { key })).toBe(false);
  expect(document.activeElement).toBe(expectedTarget);
}

test("ArrowDown and ArrowUp move between the Search box and result rows", async () => {
  await withRoutedSearchShell(
    "search-keyboard-rows",
    spies,
    async ({ view }) => {
      // "Q" matches both "Quarterly Roadmap" and "Review Q4 budget plan".
      const {
        first: firstRow,
        input,
        second: secondRow,
      } = await searchForTwoMatches(view, "Q");

      input.focus();
      expectKeyMovesFocus(input, "ArrowDown", firstRow);
      expectKeyMovesFocus(firstRow, "ArrowDown", secondRow);
      expectKeyMovesFocus(secondRow, "ArrowUp", firstRow);
      expectKeyMovesFocus(firstRow, "ArrowUp", input);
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
    },
  );
});

test("ArrowDown and ArrowUp move between the Search box and result grid tiles", async () => {
  // happy-dom has no layout, so give the virtual frame enough width for a multi-column row.
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 390,
  });
  globalThis.localStorage.setItem(SEARCH_ITEM_VIEW_STORAGE_KEY, "grid");
  await withRoutedSearchShell(
    "search-keyboard-grid",
    spies,
    async ({ view }) => {
      const {
        first: firstTile,
        input,
        second: secondTile,
      } = await searchForTwoMatches(view, "Q");
      expect(
        view.container.querySelector('[data-item-view="grid"]'),
      ).toBeTruthy();

      input.focus();
      expectKeyMovesFocus(input, "ArrowDown", firstTile);
      expectKeyMovesFocus(firstTile, "ArrowRight", secondTile);
      expectKeyMovesFocus(secondTile, "ArrowUp", input);
    },
  );
});

test("pressing Enter on a folder search result sends Explorer a focus-container-contents bus message", async () => {
  const receivedFocusMessages: string[] = [];

  function ExplorerBusReceiver() {
    useMiniAppMessage("explorer", (message) => {
      if (message.type === "focus-container-contents") {
        receivedFocusMessages.push(message.containerId);
      }
    });
    return <div>Explorer Receiver</div>;
  }

  await withRoutedSearchShell(
    "search-keyboard-folder-bus",
    spies,
    async ({ view }) => {
      const input = view.getByRole("searchbox") as HTMLInputElement;
      fireEvent.change(input, { target: { value: "Work" } });

      const workFolderButton = await waitFor(() => {
        const button = queryContainerRow(view, "folder-work");
        if (!(button instanceof HTMLButtonElement)) {
          throw new Error("Expected Work folder search result.");
        }
        return button;
      });

      workFolderButton.focus();
      fireEvent.keyDown(workFolderButton, { key: "Enter" });

      await waitFor(() => {
        expect(view.getByText("Explorer Receiver")).toBeTruthy();
        expect(receivedFocusMessages).toEqual(["folder-work"]);
      });
      expect(window.location.pathname).toBe("/app/explorer/items/folder-work");
    },
    { explorerComponent: ExplorerBusReceiver, homeAppId: "search" },
  );
});

test("opening a document search result sends Explorer an open-document-find bus message with the query", async () => {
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

  await withRoutedSearchShell(
    "search-keyboard-document-find-bus",
    spies,
    async ({ view }) => {
      const input = view.getByRole("searchbox") as HTMLInputElement;
      fireEvent.change(input, { target: { value: "Roadmap" } });

      const docButton = await waitFor(() => {
        const button = view.container.querySelector<HTMLButtonElement>(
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
        expect(view.getByText("Explorer Find Receiver")).toBeTruthy();
        expect(receivedFindMessages).toEqual([
          { localId: expectedLocalId, query: "Roadmap" },
        ]);
      });
    },
    { explorerComponent: ExplorerFindReceiver, homeAppId: "search" },
  );
});
