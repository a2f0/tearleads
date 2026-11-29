import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { EXPLORER_LABELS } from "../labels";
import type { ExplorerContextMenuState } from "./ExplorerContextMenu";
import {
  ExplorerContextMenuLayerHarness,
  rootNode,
} from "./ExplorerContextMenuLayer.testUtils";

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

const documentContextMenu: ExplorerContextMenuState = {
  id: {
    containerId: rootNode.id,
    kind: "document",
    localId: "document-1",
  },
  position: { x: 12, y: 34 },
};

test("container context menu toggles adding and removing a container from favorites", () => {
  const scopeId = "toggle-container-favorite";
  const first = render(
    <ExplorerContextMenuLayerHarness favoritesScopeId={scopeId} />,
  );

  fireEvent.click(
    first.getByRole("button", { name: EXPLORER_LABELS.addToFavoritesAction }),
  );
  expect(
    first.queryByRole("button", { name: EXPLORER_LABELS.addToFavoritesAction }),
  ).toBeNull();
  first.unmount();

  const second = render(
    <ExplorerContextMenuLayerHarness favoritesScopeId={scopeId} />,
  );
  fireEvent.click(
    second.getByRole("button", {
      name: EXPLORER_LABELS.removeFromFavoritesAction,
    }),
  );
  second.unmount();

  const third = render(
    <ExplorerContextMenuLayerHarness favoritesScopeId={scopeId} />,
  );
  expect(
    third.getByRole("button", { name: EXPLORER_LABELS.addToFavoritesAction }),
  ).toBeTruthy();
});

test("contacts container context menu toggles adding and removing from favorites", () => {
  const scopeId = "toggle-contacts-favorite";
  const first = render(
    <ExplorerContextMenuLayerHarness
      containerContextMenuVariant="contacts"
      favoritesScopeId={scopeId}
    />,
  );

  fireEvent.click(
    first.getByRole("button", { name: EXPLORER_LABELS.addToFavoritesAction }),
  );
  first.unmount();

  const second = render(
    <ExplorerContextMenuLayerHarness
      containerContextMenuVariant="contacts"
      favoritesScopeId={scopeId}
    />,
  );
  expect(
    second.getByRole("button", {
      name: EXPLORER_LABELS.removeFromFavoritesAction,
    }),
  ).toBeTruthy();
});

test("document context menu toggles adding and removing a document from favorites", () => {
  const scopeId = "toggle-document-favorite";
  const first = render(
    <ExplorerContextMenuLayerHarness
      contextMenu={documentContextMenu}
      favoritesScopeId={scopeId}
    />,
  );

  fireEvent.click(
    first.getByRole("button", { name: EXPLORER_LABELS.addToFavoritesAction }),
  );
  first.unmount();

  const second = render(
    <ExplorerContextMenuLayerHarness
      contextMenu={documentContextMenu}
      favoritesScopeId={scopeId}
    />,
  );
  fireEvent.click(
    second.getByRole("button", {
      name: EXPLORER_LABELS.removeFromFavoritesAction,
    }),
  );
  second.unmount();

  const third = render(
    <ExplorerContextMenuLayerHarness
      contextMenu={documentContextMenu}
      favoritesScopeId={scopeId}
    />,
  );
  expect(
    third.getByRole("button", { name: EXPLORER_LABELS.addToFavoritesAction }),
  ).toBeTruthy();
});
