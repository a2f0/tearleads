import { afterEach, expect, spyOn, test } from "bun:test";
import type { BlobInfo } from "@tearleads/client-sdk";
import {
  useWindowBackActionValue,
  WindowMenuProvider,
} from "@tearleads/windowing";
import {
  act,
  cleanup,
  fireEvent,
  type RenderResult,
  render,
  waitFor,
} from "@testing-library/react";
import { EMPTY_BLOB_STORE } from "../../../../../test/helpers/explorer/blobBrowserFixtures";
import {
  createTestBlobReference,
  createTestBlobRow,
  RoutedBlobBrowser,
} from "../../../../../test/helpers/explorer/blobBrowserRenderFixtures";
import type { ExplorerBlobInfoLoader } from "../../../../stores/explorer/blobInfo";
import { BLOB_LIST_LABELS } from "../../../shared/blob-pick/blob-list/blobListLabels";
import { ExplorerBlobBrowserPanel } from "./ExplorerBlobBrowserPanel";
import type { BlobBrowserRoute } from "./useBlobBrowserData";

const LIST: BlobBrowserRoute = { blobId: null, storageKey: null };
const FRONT = createTestBlobRow({ name: "front.png" });
const BACK = createTestBlobRow({
  blobId: "blob-2",
  name: "back.png",
  storageKey: "storage-2",
});

afterEach(cleanup);

function getSearch(view: RenderResult) {
  return view.getByRole("textbox", {
    name: BLOB_LIST_LABELS.searchPlaceholder,
  });
}

function getSearchText(view: RenderResult): string | null {
  return getSearch(view).getAttribute("value");
}

function BackActionProbe() {
  const backAction = useWindowBackActionValue();
  return backAction ? <span>Back is taken</span> : null;
}

/** The blob browser on a route that the test moves, as the host's Back does. */
function renderBlobBrowser(initial: {
  rows: ReadonlyArray<BlobInfo>;
  route: BlobBrowserRoute;
}) {
  const moves: Array<BlobBrowserRoute & { replace: boolean }> = [];
  const searches: string[] = [];
  // As in the app, the loader changes only when there is something new to read.
  const createLoader =
    (rows: ReadonlyArray<BlobInfo>): ExplorerBlobInfoLoader =>
    async ({ query = "" } = {}) => {
      searches.push(query);
      const found = rows.filter((blob) =>
        [blob.name, blob.blobId, blob.storageKey].some((text) =>
          text?.includes(query),
        ),
      );
      return { rows: found, totalCount: found.length };
    };
  let { route } = initial;
  let loadBlobInfo = createLoader(initial.rows);
  const createElement = () => {
    return (
      <WindowMenuProvider>
        <ExplorerBlobBrowserPanel
          blobStore={EMPTY_BLOB_STORE}
          loadBlobInfo={loadBlobInfo}
          nodes={[]}
          onCancelBlobPick={() => undefined}
          online
          openBlobBrowserRoute={(target, options) => {
            route = {
              blobId: target?.blobId ?? null,
              storageKey: target?.storageKey ?? null,
            };
            moves.push({ ...route, replace: options?.replace ?? false });
          }}
          openDocumentInfoRoute={() => undefined}
          route={route}
          selectDocumentProjection={() => undefined}
        />
        <BackActionProbe />
      </WindowMenuProvider>
    );
  };
  const view = render(createElement());
  const update = () => act(async () => view.rerender(createElement()));
  return {
    follow: (nextRoute: BlobBrowserRoute) => {
      route = nextRoute;
      return update();
    },
    moves,
    searches,
    open: async (blobId: string) => {
      fireEvent.click(await view.findByRole("button", { name: blobId }));
      await update();
    },
    setRows: (nextRows: ReadonlyArray<BlobInfo>) => {
      loadBlobInfo = createLoader(nextRows);
      return update();
    },
    update,
    view,
  };
}

test("a blob opens on its route, and the list keeps its search for the way back", async () => {
  const { follow, moves, open, view } = renderBlobBrowser({
    rows: [FRONT, BACK],
    route: LIST,
  });
  await view.findByRole("button", { name: "blob-1" });
  fireEvent.change(getSearch(view), { target: { value: "back" } });
  await waitFor(() =>
    expect(view.queryByRole("button", { name: "blob-1" })).toBeNull(),
  );

  await open("blob-2");
  expect(moves).toEqual([
    { blobId: "blob-2", replace: false, storageKey: null },
  ]);
  expect(view.getByText("Blob Metadata")).toBeTruthy();
  // Back is the host's, for the blob is a step of its history.
  expect(view.queryByText("Back is taken")).toBeNull();

  await follow(LIST);
  expect(view.queryByText("Blob Metadata")).toBeNull();
  expect(getSearchText(view)).toBe("back");
  expect(await view.findByRole("button", { name: "blob-2" })).toBeTruthy();
  expect(view.queryByRole("button", { name: "blob-1" })).toBeNull();
});

test("a link opens its blob, and leaves the list as it was", async () => {
  const { follow, moves, view } = renderBlobBrowser({
    rows: [FRONT, BACK],
    route: { blobId: null, storageKey: "storage-2" },
  });
  expect(await view.findByText("Blob Metadata")).toBeTruthy();
  expect(view.queryByText("Back is taken")).toBeNull();

  await follow(LIST);
  expect(getSearchText(view)).toBe("");
  expect(await view.findByRole("button", { name: "blob-1" })).toBeTruthy();
  expect(moves).toEqual([]);
});

test("a linked blob opens once it is here, unless another search is made", async () => {
  const { moves, searches, setRows, update, view } = renderBlobBrowser({
    rows: [FRONT],
    route: { blobId: "blob-2", storageKey: null },
  });
  await update();
  expect(getSearchText(view)).toBe("blob-2");
  await setRows([FRONT, BACK]);
  expect(await view.findByText("Blob Metadata")).toBeTruthy();

  await setRows([FRONT]);
  searches.length = 0;
  fireEvent.change(getSearch(view), {
    target: { value: "front" },
  });
  expect(moves).toEqual([{ ...LIST, replace: true }]);
  await update();
  expect(await view.findByRole("button", { name: "blob-1" })).toBeTruthy();
  expect(getSearchText(view)).toBe("front");
  // The whole list is not read on the way from the one search to the other.
  expect(new Set(searches)).toEqual(new Set(["front"]));
});

test("an open blob that uploads stays open under its new id", async () => {
  const pending = createTestBlobRow({ blobId: null, storageKey: "storage-3" });
  const { moves, open, setRows, view } = renderBlobBrowser({
    rows: [pending],
    route: LIST,
  });
  await open("storage-3");
  expect(moves).toEqual([
    { blobId: null, replace: false, storageKey: "storage-3" },
  ]);
  await setRows([
    createTestBlobRow({ blobId: "blob-3", storageKey: "storage-3" }),
  ]);
  expect((await view.findAllByText("blob-3")).length).toBeGreaterThan(0);
  expect(view.getByText("Blob Metadata")).toBeTruthy();
});

test("correcting a link's search leaves the caret where it is", async () => {
  const view = render(
    <RoutedBlobBrowser
      blobStore={EMPTY_BLOB_STORE}
      loadBlobInfo={async () => ({ rows: [], totalCount: 0 })}
      nodes={[]}
      onCancelBlobPick={() => undefined}
      online
      openDocumentInfoRoute={() => undefined}
      route={{ blobId: "blob-2", storageKey: null }}
      selectDocumentProjection={() => undefined}
    />,
  );
  await act(async () => undefined);
  const search = getSearch(view);
  if (!(search instanceof HTMLInputElement)) throw new Error("No search box");
  search.focus();
  const moveCaret = spyOn(search, "setSelectionRange");
  fireEvent.change(search, { target: { value: "blob-1-2" } });
  await act(async () => undefined);
  expect(getSearchText(view)).toBe("blob-1-2");
  expect(document.activeElement).toBe(search);
  expect(moveCaret).not.toHaveBeenCalled();
});

test("a row's menu closes when Back or Forward opens a blob", async () => {
  const { follow, view } = renderBlobBrowser({ rows: [FRONT], route: LIST });
  fireEvent.contextMenu(await view.findByRole("button", { name: "blob-1" }));
  expect(view.getByText("Download")).toBeTruthy();
  await follow({ blobId: "blob-1", storageKey: null });
  expect(view.getByText("Blob Metadata")).toBeTruthy();
  expect(document.querySelector(".menu")).toBeNull();
});

test.each([
  { bytes: "other bytes", storageKey: "storage-2" },
  { bytes: "the same bytes", storageKey: "storage-1" },
])(
  "a document's menu closes when Back leads to a blob of $bytes",
  async ({ storageKey }) => {
    const references = [createTestBlobReference()];
    const { follow, open, view } = renderBlobBrowser({
      rows: [
        { ...FRONT, references },
        { ...BACK, references, storageKey },
      ],
      route: LIST,
    });
    await open("blob-1");
    await follow({ blobId: "blob-2", storageKey: null });
    fireEvent.contextMenu(
      await view.findByRole("button", { name: "Linked Note" }),
    );
    await waitFor(() => expect(document.querySelector(".menu")).toBeTruthy());
    await follow({ blobId: "blob-1", storageKey: null });
    expect(
      await view.findByRole("button", { name: "Linked Note" }),
    ).toBeTruthy();
    expect(document.querySelector(".menu")).toBeNull();
  },
);

test("Forward reads a blob again after the list was sorted", async () => {
  const { follow, open, setRows, view } = renderBlobBrowser({
    rows: [FRONT, BACK],
    route: LIST,
  });
  await open("blob-1");
  await follow(LIST);
  fireEvent.click(await view.findByRole("button", { name: "MIME" }));
  // The list's page may no longer hold the blob, so nothing keeps it current.
  await setRows([BACK]);
  await follow({ blobId: "blob-1", storageKey: null });
  expect(view.queryByText("Blob Metadata")).toBeNull();
});

test("Forward reads a blob again that another search left out", async () => {
  const { follow, open, setRows, view } = renderBlobBrowser({
    rows: [FRONT, BACK],
    route: LIST,
  });
  await open("blob-1");
  await follow(LIST);
  fireEvent.change(getSearch(view), { target: { value: "blob-2" } });
  await waitFor(() =>
    expect(view.queryByRole("button", { name: "blob-1" })).toBeNull(),
  );
  await setRows([{ ...FRONT, mimeType: "image/png" }, BACK]);
  await follow({ blobId: "blob-1", storageKey: null });
  expect(await view.findByText("image/png")).toBeTruthy();
  expect(view.queryByText("text/plain")).toBeNull();
});

test("a blob opened from a link's search is not read again", async () => {
  const { open, searches, view } = renderBlobBrowser({
    rows: [FRONT, BACK],
    route: { blobId: "blob", storageKey: null },
  });
  await view.findByRole("button", { name: "blob-2" });
  searches.length = 0;
  await open("blob-2");
  expect(view.getByText("Blob Metadata")).toBeTruthy();
  expect(searches).not.toContain("blob-2");
});
