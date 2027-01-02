import { afterEach, expect, test } from "bun:test";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { createMockEngineClient } from "../../../test/helpers/engine/mockEngineClient";
import {
  BUDGET_SUMMARY,
  FavoritesWindow,
  favoriteFolder,
  mockFavoritesRuntime,
  WORK_FOLDER_ID,
} from "../../../test/helpers/favorites/favoritesRuntime";
import { undoAfterEach } from "../../../test/helpers/undoAfterEach";
import { useFavorites } from "../../stores/favorites/FavoritesProvider";
import {
  getFavoritesStorageKey,
  saveLocalFavorites,
} from "../../stores/favorites/localFavoritesStorage";
import { FAVORITES_LABELS } from "./labels";

const restores = undoAfterEach();

afterEach(() => {
  globalThis.localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const WORK_NODE = favoriteFolder(WORK_FOLDER_ID, "Work");

/** Pins these items for the identity, in the order given. */
function pin(kind: "container" | "document", ids: ReadonlyArray<string>) {
  saveLocalFavorites(
    getFavoritesStorageKey("fp-alice"),
    ids.map((id) => ({ addedAt: "2026-02-01T00:00:00.000Z", id, kind })),
  );
}

function ShrinkFavoritesButton({
  removeIds,
}: {
  readonly removeIds: ReadonlyArray<string>;
}) {
  const { removeFavorite } = useFavorites();
  return (
    <button
      onClick={() => {
        for (const containerId of removeIds) {
          removeFavorite({ containerId, kind: "container" });
        }
      }}
      type="button"
    >
      Shrink Favorites
    </button>
  );
}

test("waits for containersReady before resolving pinned documents on cold boot", async () => {
  pin("document", [BUDGET_SUMMARY.id]);
  const runtime = mockFavoritesRuntime(restores, {
    containersReady: false,
    documents: [BUDGET_SUMMARY],
    nodes: [],
  });

  const view = render(<FavoritesWindow />);
  expect(view.getByText(FAVORITES_LABELS.loadingLabel)).toBeTruthy();
  expect(
    view.queryByRole("button", { name: FAVORITES_LABELS.emptyListLink }),
  ).toBeNull();
  expect(runtime.documentLoads()).toBe(0);

  act(() => {
    runtime.setContainersReady([WORK_NODE]);
  });

  await waitFor(() => {
    expect(view.getByRole("button", { name: "Q4 Budget" })).toBeTruthy();
  });
  expect(runtime.documentLoads()).toBe(1);
});

test("clears in-flight container refresh indicator across scope switches", async () => {
  pin("container", [WORK_NODE.id]);
  const firstRefresh = Promise.withResolvers<void>();
  const runtime = mockFavoritesRuntime(restores, {
    nodes: [WORK_NODE],
    refreshContainers: () => firstRefresh.promise,
  });

  const view = render(<FavoritesWindow />);
  fireEvent.click(view.getByRole("button", { name: "Refresh Probe (idle)" }));
  await waitFor(() => {
    expect(
      view.getByRole("button", { name: "Refresh Probe (busy)" }),
    ).toBeTruthy();
  });

  runtime.signInAs("fp-bob");
  view.rerender(<FavoritesWindow scopeId="fp-bob" />);

  expect(
    view.getByRole("button", { name: "Refresh Probe (idle)" }),
  ).toBeTruthy();

  firstRefresh.resolve();
  await Promise.resolve();
  expect(
    view.getByRole("button", { name: "Refresh Probe (idle)" }),
  ).toBeTruthy();
});

test("clamps virtual row offset when a scrolled favorites list shrinks", async () => {
  const nodes = Array.from({ length: 60 }, (_, index) =>
    favoriteFolder(
      `folder-${String(index + 1).padStart(2, "0")}`,
      `Folder ${String(index + 1).padStart(2, "0")}`,
    ),
  );
  pin(
    "container",
    nodes.map((node) => node.id),
  );
  mockFavoritesRuntime(restores, { nodes });

  const removeIds = nodes.slice(3).map((node) => node.id);
  const view = render(
    <FavoritesWindow>
      <ShrinkFavoritesButton removeIds={removeIds} />
    </FavoritesWindow>,
  );

  const frame = view.container.querySelector(".favorites-item-table-wrap");
  expect(frame).toBeTruthy();
  if (!frame) {
    throw new Error("Missing favorites table frame");
  }
  frame.scrollTop = 1800;
  fireEvent.scroll(frame);

  await waitFor(() => {
    expect(view.queryByRole("button", { name: "Folder 01" })).toBeNull();
  });

  fireEvent.click(view.getByRole("button", { name: "Shrink Favorites" }));

  await waitFor(() => {
    expect(view.getByRole("button", { name: "Folder 01" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Folder 02" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Folder 03" })).toBeTruthy();
  });
});

test("reloads quietly on engine favorites updates while manual refresh stays busy", async () => {
  const workContainer = {
    displayName: "Work",
    effectiveAccessLevel: "admin",
    icon: null,
    id: WORK_FOLDER_ID,
    localCreatedAt: "2026-01-01T00:00:00.000Z",
    localUpdatedAt: "2026-02-01T00:00:00.000Z",
    organizationId: "org-1",
    parentId: null,
    primaryDocumentId: null,
    syncState: "synced",
    systemSlot: null,
  };
  const makeEngineDoc = (title: string) => ({
    avatar: null,
    containerId: WORK_FOLDER_ID,
    createdAt: "2026-01-05T00:00:00.000Z",
    documentId: "remote-budget",
    documentKind: "note",
    icon: null,
    localId: BUDGET_SUMMARY.id,
    syncState: "synced",
    title,
    updatedAt: "2026-02-10T00:00:00.000Z",
  });
  const mockEngine = createMockEngineClient();
  mockEngine.emitSlice("favorites", {
    containers: [workContainer],
    documents: [makeEngineDoc("Q4 Budget")],
  });
  pin("document", [BUDGET_SUMMARY.id]);
  const manualRefresh = Promise.withResolvers<void>();
  mockFavoritesRuntime(restores, {
    documents: [BUDGET_SUMMARY],
    engineClient: mockEngine.client,
    nodes: [WORK_NODE],
    refreshContainers: () => manualRefresh.promise,
  });

  const view = render(<FavoritesWindow />);
  const refreshButton = (state: "busy" | "idle") =>
    view.getByRole("button", { name: `Refresh Probe (${state})` });
  await waitFor(() =>
    expect(view.getByRole("button", { name: "Q4 Budget" })).toBeTruthy(),
  );

  // Manual Refresh keeps Refresh Probe busy while container refresh is in flight.
  fireEvent.click(refreshButton("idle"));
  await waitFor(() => expect(refreshButton("busy")).toBeTruthy());
  await act(async () => {
    manualRefresh.resolve();
    await manualRefresh.promise;
  });
  await waitFor(() => expect(refreshButton("idle")).toBeTruthy());

  // Updating the favorited document via engine favorites slice updates quietly without flipping Refresh busy.
  act(() => {
    mockEngine.emitSlice("favorites", {
      containers: [workContainer],
      documents: [makeEngineDoc("Q4 Budget Final")],
    });
  });
  await waitFor(() =>
    expect(view.getByRole("button", { name: "Q4 Budget Final" })).toBeTruthy(),
  );
  expect(refreshButton("idle")).toBeTruthy();
});
