import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import {
  createSearchShellFixture,
  installBrowserHistoryHarness,
  renderRoutedSearchShell,
} from "../../../test/helpers/searchHistoryRestoreTestUtils";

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
