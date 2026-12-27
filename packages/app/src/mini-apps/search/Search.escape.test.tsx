import { afterEach, describe, expect, test } from "bun:test";
import { fireEvent, type RenderResult, waitFor } from "@testing-library/react";
import {
  queryDocumentRow,
  searchAndWaitForDocument,
  waitForDocumentRow,
  waitForEnabledCurrentFolderButton,
  withRoutedSearchShell,
} from "../../../test/helpers/search/searchShellHarness";
import { createSpyCleanup } from "../../../test/helpers/search/searchTestHarness";
import { SEARCH_LABELS } from "./labels";

const spies = createSpyCleanup();

afterEach(() => spies.reset());

// Mounts routed Search with a query that matches the seeded roadmap note.
async function withRoadmapResults(
  dbName: string,
  run: (view: RenderResult, input: HTMLInputElement) => Promise<void>,
): Promise<void> {
  await withRoutedSearchShell(dbName, spies, async ({ view }) => {
    const input = view.getByRole("searchbox") as HTMLInputElement;
    await searchAndWaitForDocument(view, "994411", "doc-roadmap");
    await run(view, input);
  });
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
      expect(queryDocumentRow(view, "doc-roadmap")).toBeNull();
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
      fireEvent.click(await waitForEnabledCurrentFolderButton(view));
      fireEvent.click(
        view.getByRole("combobox", { name: SEARCH_LABELS.folderPickerLabel }),
      );
      pressEscapeOn(await waitFor(() => view.getByRole("textbox")));
      expect(view.queryByRole("listbox")).toBeNull();
      expect(input.value).toBe("994411");

      await waitForDocumentRow(view, "doc-roadmap");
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
});
