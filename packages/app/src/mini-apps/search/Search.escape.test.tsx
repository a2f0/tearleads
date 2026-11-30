import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import {
  createSearchShellFixture,
  installBrowserHistoryHarness,
  renderRoutedSearchShell,
} from "../../../test/helpers/searchHistoryRestoreTestUtils";
import { SEARCH_LABELS } from "./labels";

const activeSpies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
});

type SearchShellView = ReturnType<typeof renderRoutedSearchShell>;

// Mounts routed Search with a query that matches the seeded roadmap note.
async function withRoadmapResults(
  dbName: string,
  run: (view: SearchShellView, input: HTMLInputElement) => Promise<void>,
): Promise<void> {
  const history = installBrowserHistoryHarness("/app/search");
  const { database, sdk } = await createSearchShellFixture(dbName, activeSpies);
  let view: SearchShellView | null = null;
  try {
    const mounted = renderRoutedSearchShell();
    view = mounted;
    const input = mounted.getByRole("searchbox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "994411" } });
    await waitFor(() => {
      expect(queryRoadmapRow(mounted)).not.toBeNull();
    });
    await run(mounted, input);
  } finally {
    view?.unmount();
    sdk.dispose();
    database.close();
    history.restore();
  }
}

function queryRoadmapRow(view: SearchShellView): Element | null {
  return view.container.querySelector('[data-document-local-id="doc-roadmap"]');
}

function pressEscapeOn(element: Element | null): void {
  if (!(element instanceof HTMLElement)) {
    throw new Error("Expected an element to press Escape on");
  }
  element.focus();
  fireEvent.keyDown(element, { key: "Escape" });
}

describe("Search Escape clears the query", () => {
  test("from a focused result and from a toolbar control, returning to the search box", async () => {
    await withRoadmapResults("search-escape-results", async (view, input) => {
      fireEvent.keyDown(input, { key: "ArrowDown" });
      const result = document.activeElement;
      expect(result?.getAttribute("data-document-local-id")).toBe(
        "doc-roadmap",
      );

      pressEscapeOn(result);

      expect(input.value).toBe("");
      expect(document.activeElement).toBe(input);
      expect(queryRoadmapRow(view)).toBeNull();
      expect(view.getByText(SEARCH_LABELS.emptyPromptTitle)).toBeTruthy();

      fireEvent.change(input, { target: { value: "994411" } });
      pressEscapeOn(
        view.getByRole("button", { name: SEARCH_LABELS.globalScope }),
      );

      expect(input.value).toBe("");
      expect(document.activeElement).toBe(input);
    });
  });

  test("not when an open dropdown or results header uses Escape", async () => {
    await withRoadmapResults("search-escape-kept", async (view, input) => {
      const typeMenu = view.getByRole("combobox", {
        name: SEARCH_LABELS.documentTypeFilterLabel,
      });
      fireEvent.click(typeMenu);
      expect(view.getByRole("listbox")).toBeTruthy();
      pressEscapeOn(typeMenu);
      expect(view.queryByRole("listbox")).toBeNull();
      expect(input.value).toBe("994411");

      // The folder picker's filter box is portaled, but its keys still reach
      // the Search panel through React.
      fireEvent.click(
        await waitFor(() => {
          const button = view.getByRole("button", {
            name: /Current folder/,
          }) as HTMLButtonElement;
          expect(button.disabled).toBe(false);
          return button;
        }),
      );
      fireEvent.click(
        view.getByRole("combobox", { name: SEARCH_LABELS.folderPickerLabel }),
      );
      pressEscapeOn(await waitFor(() => view.getByRole("textbox")));
      expect(view.queryByRole("listbox")).toBeNull();
      expect(input.value).toBe("994411");

      await waitFor(() => {
        expect(queryRoadmapRow(view)).not.toBeNull();
      });
      const header = view.getByRole("button", {
        name: SEARCH_LABELS.nameColumn,
      });
      pressEscapeOn(header);
      expect(input.value).toBe("994411");
      expect(
        document.activeElement?.getAttribute("data-document-local-id"),
      ).toBe("doc-roadmap");
    });
  });

  test("ArrowUp from the top result row or grid tile returns focus to the search box", async () => {
    const history = installBrowserHistoryHarness("/app/search");
    const { database, sdk } = await createSearchShellFixture(
      "search-arrow-up-box",
      activeSpies,
    );
    let view: SearchShellView | null = null;
    try {
      view = renderRoutedSearchShell();
      const input = view.getByRole("searchbox") as HTMLInputElement;
      // "Q" matches both "Quarterly Roadmap" and "Review Q4 budget plan".
      fireEvent.change(input, { target: { value: "Q" } });
      const rows = await waitFor(() => {
        const buttons = view?.container.querySelectorAll<HTMLButtonElement>(
          "[data-document-local-id]",
        );
        if (!buttons || buttons.length < 2) {
          throw new Error("Expected two search matches.");
        }
        return Array.from(buttons);
      });
      const [firstRow, secondRow] = rows;
      if (!firstRow || !secondRow) {
        throw new Error("Expected first and second search rows.");
      }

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
    } finally {
      view?.unmount();
      sdk.dispose();
      database.close();
      history.restore();
    }
  });
});
