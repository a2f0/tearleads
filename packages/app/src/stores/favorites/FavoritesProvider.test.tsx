import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  FavoritesStorageProvider,
  getFavoriteRecordKey,
  useFavorites,
} from "./FavoritesProvider";

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

function FavoritesProbe({ label }: { readonly label: string }) {
  const { favorites, isFavorite, toggleFavorite } = useFavorites();
  const folderFav = isFavorite({ containerId: "folder-a", kind: "container" });
  const docFav = isFavorite({ kind: "document", localId: "doc-b" });

  return (
    <section aria-label={label}>
      <output data-testid={`${label}-keys`}>
        {favorites.map(getFavoriteRecordKey).join(",")}
      </output>
      <button
        onClick={() =>
          toggleFavorite({ containerId: "folder-a", kind: "container" })
        }
        type="button"
      >
        {label}:folder:{folderFav ? "yes" : "no"}
      </button>
      <button
        onClick={() => toggleFavorite({ kind: "document", localId: "doc-b" })}
        type="button"
      >
        {label}:doc:{docFav ? "yes" : "no"}
      </button>
    </section>
  );
}

test("persists favorites locally, syncs peer providers in the same scope, and isolates scopes", () => {
  const view = render(
    <>
      <FavoritesStorageProvider scopeId="alice">
        <FavoritesProbe label="explorer" />
      </FavoritesStorageProvider>
      <FavoritesStorageProvider scopeId="alice">
        <FavoritesProbe label="favorites" />
      </FavoritesStorageProvider>
      <FavoritesStorageProvider scopeId="bob">
        <FavoritesProbe label="bob" />
      </FavoritesStorageProvider>
    </>,
  );

  fireEvent.click(view.getByRole("button", { name: "explorer:folder:no" }));
  fireEvent.click(view.getByRole("button", { name: "explorer:doc:no" }));

  expect(view.getByTestId("explorer-keys").textContent).toBe(
    "container:folder-a,document:doc-b",
  );
  expect(view.getByTestId("favorites-keys").textContent).toBe(
    "container:folder-a,document:doc-b",
  );
  expect(view.getByTestId("bob-keys").textContent).toBe("");

  view.unmount();

  const reloaded = render(
    <FavoritesStorageProvider scopeId="alice">
      <FavoritesProbe label="reloaded" />
    </FavoritesStorageProvider>,
  );

  expect(reloaded.getByTestId("reloaded-keys").textContent).toBe(
    "container:folder-a,document:doc-b",
  );
});
