import { afterEach, expect, test } from "bun:test";
import {
  type ContainerNode,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { ExplorerNewStructuredDocumentPanel } from "../document/ExplorerNewStructuredDocumentPanel";

afterEach(cleanup);

const rootNode: ContainerNode = {
  id: "root-container",
  kind: "container",
  name: "Root",
  organizationId: "org-1",
  parentId: null,
  syncState: syncedContainerDocumentObjectSyncState,
};

test("ExplorerNewStructuredDocumentPanel supports filter ArrowDown, 2D tile arrows, Enter activation, and Escape clear", () => {
  const createdKinds: string[] = [];
  const view = render(
    <ExplorerNewStructuredDocumentPanel
      onCreateDocument={(kind) => createdKinds.push(kind)}
      selectedNode={rootNode}
    />,
  );

  const searchInput = view.getByRole("searchbox");
  const tiles = view.container.querySelectorAll<HTMLButtonElement>(
    ".explorer-document-type-button",
  );
  const firstTile = tiles[0];
  const secondTile = tiles[1];
  if (!firstTile || !secondTile) {
    throw new Error("Expected at least two structured document type tiles.");
  }

  // Modified Alt+ArrowDown inside search input must NOT hijack focus.
  searchInput.focus();
  expect(
    fireEvent.keyDown(searchInput, { altKey: true, key: "ArrowDown" }),
  ).toBe(true);
  expect(document.activeElement).toBe(searchInput);

  // Plain ArrowDown moves focus from the search input into the first tile.
  expect(fireEvent.keyDown(searchInput, { key: "ArrowDown" })).toBe(false);
  expect(document.activeElement).toBe(firstTile);

  // ArrowRight navigates across tiles and Enter creates the highlighted kind.
  fireEvent.keyDown(firstTile, { key: "ArrowRight" });
  expect(document.activeElement).toBe(secondTile);
  fireEvent.keyDown(secondTile, { key: "Enter" });
  expect(createdKinds).toHaveLength(1);

  // Escape clears a non-empty filter query.
  fireEvent.change(searchInput, { target: { value: "note" } });
  expect((searchInput as HTMLInputElement).value).toBe("note");
  fireEvent.keyDown(searchInput, { key: "Escape" });
  expect((searchInput as HTMLInputElement).value).toBe("");
});
