import { afterEach, expect, test } from "bun:test";
import {
  createEngineClient,
  type EngineSliceSnapshot,
  type EngineTransport,
  type EngineTransportPushHandlers,
} from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "../../providers/engine/EngineProvider";
import { AppHostConfigProvider } from "../../providers/host/AppHostConfigProvider";
import {
  type FavoritesContextValue,
  FavoritesStorageProvider,
  getFavoriteRecordKey,
  useFavorites,
} from "./FavoritesProvider";
import {
  clearLocalFavoritesForScope,
  getFavoritesStorageKey,
} from "./localFavoritesStorage";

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

test("reloads on dynamic scope changes, ignores writes while scope is unsettled, and clears on wipe", () => {
  const view = render(
    <FavoritesStorageProvider scopeId={null}>
      <FavoritesProbe label="active" />
    </FavoritesStorageProvider>,
  );

  // Writes before an identity scope settles are ignored and never hit storage.
  fireEvent.click(view.getByRole("button", { name: "active:folder:no" }));
  expect(view.getByTestId("active-keys").textContent).toBe("");
  expect(globalThis.localStorage.length).toBe(0);

  view.rerender(
    <FavoritesStorageProvider scopeId="alice">
      <FavoritesProbe label="active" />
    </FavoritesStorageProvider>,
  );
  fireEvent.click(view.getByRole("button", { name: "active:folder:no" }));
  expect(view.getByTestId("active-keys").textContent).toBe(
    "container:folder-a",
  );

  // Switching scope loads bob's empty state without touching alice's storage.
  view.rerender(
    <FavoritesStorageProvider scopeId="bob">
      <FavoritesProbe label="active" />
    </FavoritesStorageProvider>,
  );
  expect(view.getByTestId("active-keys").textContent).toBe("");
  fireEvent.click(view.getByRole("button", { name: "active:doc:no" }));
  expect(view.getByTestId("active-keys").textContent).toBe("document:doc-b");

  // Switching back to alice restores alice's favorites, and wiping clears them.
  view.rerender(
    <FavoritesStorageProvider scopeId="alice">
      <FavoritesProbe label="active" />
    </FavoritesStorageProvider>,
  );
  expect(view.getByTestId("active-keys").textContent).toBe(
    "container:folder-a",
  );

  act(() => {
    clearLocalFavoritesForScope("alice");
  });
  expect(view.getByTestId("active-keys").textContent).toBe("");
  expect(
    globalThis.localStorage.getItem(getFavoritesStorageKey("alice")),
  ).toBeNull();
  expect(
    globalThis.localStorage.getItem(getFavoritesStorageKey("bob")),
  ).not.toBeNull();
});

test("consumes live Rust EngineClient favorites slice with push invalidations and falls back cleanly when closed", async () => {
  let revision = 1;
  let folderTitle = "Alpha Folder";
  let docTitle = "Draft Plan";
  let pushHandlers: EngineTransportPushHandlers | null = null;
  const requestedParams: Array<{
    readonly containerIds: ReadonlyArray<string>;
    readonly documentLocalIds: ReadonlyArray<string>;
  }> = [];

  const transport: EngineTransport = {
    async close() {},
    async execute(command) {
      if (
        command.method === "getSliceSnapshot" &&
        command.slice === "favorites"
      ) {
        const containerIds = command.params?.containerIds ?? [];
        const documentLocalIds = command.params?.documentLocalIds ?? [];
        requestedParams.push({ containerIds, documentLocalIds });
        const snapshot: EngineSliceSnapshot<"favorites"> = {
          revision,
          slice: "favorites",
          state: {
            containers: containerIds.map((id) => ({
              displayName: id === "folder-a" ? folderTitle : id,
              effectiveAccessLevel: "write",
              id,
              localUpdatedAt: "2026-01-01T00:00:00Z",
              organizationId: "org-1",
              parentId: null,
              rootLaneMember: true,
              systemSlot: null,
            })),
            documents: documentLocalIds.map((localId) => ({
              documentId: `remote-${localId}`,
              documentKind: "note",
              localId,
              title: localId === "doc-b" ? docTitle : localId,
              updatedAt: "2026-01-02T00:00:00Z",
            })),
          },
        };
        return { kind: "sliceSnapshot", snapshot };
      }
      return { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      pushHandlers = handlers;
      return () => {
        pushHandlers = null;
      };
    },
  };

  const captured: {
    favorites: FavoritesContextValue | null;
    host: EngineHostContextValue | null;
  } = {
    favorites: null,
    host: null,
  };

  function EngineFavoritesProbe() {
    captured.host = useOptionalEngineHost();
    captured.favorites = useFavorites();
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => createEngineClient(transport),
    wsUrl: "ws://localhost:3001/events",
  });

  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <EngineProvider>
        <FavoritesStorageProvider scopeId="alice">
          <EngineFavoritesProbe />
        </FavoritesStorageProvider>
      </EngineProvider>
    </AppHostConfigProvider>,
  );

  // Legacy mode (engine closed): engineSlice is null, local favorites still work.
  expect(captured.favorites?.engineSlice).toBeNull();
  act(() => {
    captured.favorites?.addFavorite({
      containerId: "folder-a",
      kind: "container",
    });
    captured.favorites?.addFavorite({ kind: "document", localId: "doc-b" });
  });
  expect(captured.favorites?.favorites).toHaveLength(2);
  expect(captured.favorites?.engineSlice).toBeNull();

  // Open Rust engine: FavoritesProvider immediately subscribes to "favorites".
  await act(async () => {
    await captured.host?.open({
      dbName: "favorites-slice-test",
      key: "k",
      persistence: "memory",
      scopeKey: "alice",
    });
  });

  await waitFor(() => {
    expect(captured.favorites?.engineSlice?.status).toBe("ready");
  });
  expect(captured.favorites?.engineSlice?.revision).toBe(1);
  expect(
    captured.favorites?.engineSlice?.state?.containers.map(
      (c) => c.displayName,
    ),
  ).toEqual(["Alpha Folder"]);
  expect(
    captured.favorites?.engineSlice?.state?.documents.map((d) => d.title),
  ).toEqual(["Draft Plan"]);
  expect(requestedParams.at(-1)).toEqual({
    containerIds: ["folder-a"],
    documentLocalIds: ["doc-b"],
  });

  // Push invalidation for "favorites" refreshes slice snapshot reactively.
  revision = 2;
  folderTitle = "Renamed Folder";
  docTitle = "Final Plan";
  act(() => {
    pushHandlers?.onInvalidateSlices?.(["favorites"]);
  });

  await waitFor(() => {
    expect(captured.favorites?.engineSlice?.revision).toBe(2);
    expect(
      captured.favorites?.engineSlice?.state?.containers.map(
        (c) => c.displayName,
      ),
    ).toEqual(["Renamed Folder"]);
    expect(
      captured.favorites?.engineSlice?.state?.documents.map((d) => d.title),
    ).toEqual(["Final Plan"]);
  });

  // Removing a favorite updates slice params and re-queries the Rust engine.
  act(() => {
    captured.favorites?.removeFavorite({ kind: "document", localId: "doc-b" });
  });
  await waitFor(() => {
    expect(requestedParams.at(-1)).toEqual({
      containerIds: ["folder-a"],
      documentLocalIds: [],
    });
    expect(captured.favorites?.engineSlice?.state?.documents).toEqual([]);
  });

  // Closing the Rust engine falls back seamlessly to localFavoritesStorage.
  await act(async () => {
    await captured.host?.close();
  });
  expect(captured.favorites?.engineSlice).toBeNull();
  expect(captured.favorites?.favorites.map(getFavoriteRecordKey)).toEqual([
    "container:folder-a",
  ]);

  view.unmount();
});
