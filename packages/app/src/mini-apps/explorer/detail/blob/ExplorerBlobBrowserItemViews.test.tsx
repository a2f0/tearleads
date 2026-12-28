import { afterEach, expect, test } from "bun:test";
import type { BlobInfo, BlobInfoInput } from "@tearleads/client-sdk";
import {
  useWindowTitleBarActions,
  WindowMenuProvider,
} from "@tearleads/windowing";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import {
  createBlobRows,
  EMPTY_BLOB_STORE,
} from "../../../../../test/helpers/explorer/blobBrowserFixtures";
import { RoutedBlobBrowser } from "../../../../../test/helpers/explorer/blobBrowserRenderFixtures";
import { FileTextIcon } from "../../../../components/icons/themedIcons";
import { BLOB_LIST_LABELS } from "../../../shared/blob-pick/blob-list/blobListLabels";

const STORAGE_KEY = "tearleads.blob-browser:item-view";

const originalClientWidthDescriptor = Object.getOwnPropertyDescriptor(
  globalThis.HTMLElement?.prototype ?? {},
  "clientWidth",
);

afterEach(() => {
  cleanup();
  localStorage.removeItem(STORAGE_KEY);
  if (originalClientWidthDescriptor) {
    Object.defineProperty(
      HTMLElement.prototype,
      "clientWidth",
      originalClientWidthDescriptor,
    );
  }
});

// happy-dom has no layout, so stand in for the frame width a browser measures.
function mockFrameWidth(width: number) {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => width,
  });
}

// Stands in for the window chrome, which renders the registered actions.
function ToolbarProbe() {
  const actions = useWindowTitleBarActions();

  return (
    <div aria-label="Toolbar" role="toolbar">
      {actions.map((action) => (
        <button
          aria-label={action.label}
          key={action.id}
          type="button"
          onClick={action.onClick}
        />
      ))}
    </div>
  );
}

async function renderBlobBrowser(
  input: { onPickBlob?: ((blob: BlobInfo) => void) | undefined } = {},
) {
  const rows = createBlobRows(2);
  const requests: Array<{ limit: number; offset: number }> = [];
  const view = render(
    <WindowMenuProvider>
      <RoutedBlobBrowser
        blobStore={EMPTY_BLOB_STORE}
        loadBlobInfo={async (query: BlobInfoInput = {}) => {
          requests.push({ limit: query.limit ?? 0, offset: query.offset ?? 0 });
          return { rows, totalCount: rows.length };
        }}
        nodes={[]}
        online={true}
        onCancelBlobPick={() => undefined}
        onPickBlob={input.onPickBlob}
        openDocumentInfoRoute={() => undefined}
        pickTarget={
          input.onPickBlob
            ? {
                containerId: "container-1",
                localId: "local-document-1",
                slotAccept: "image",
                slotId: "front-image",
                slotLabel: "Front Image",
              }
            : null
        }
        route={{ blobId: null, storageKey: null }}
        selectDocumentProjection={() => undefined}
      />
      <ToolbarProbe />
    </WindowMenuProvider>,
  );
  await act(async () => undefined);
  return { requests, view };
}

function screenOf(view: ReturnType<typeof render>): HTMLElement {
  const screen = view.container.querySelector<HTMLElement>(
    ".explorer-blob-browser-screen",
  );
  if (!screen) {
    throw new Error("Expected the blob list screen.");
  }
  return screen;
}

function fileTextIconPath(weight: "light" | "regular"): string | null {
  const probe = render(<FileTextIcon weight={weight} />);
  const d = probe.container.querySelector("path")?.getAttribute("d") ?? null;
  probe.unmount();
  return d;
}

test("the toolbar switch cycles the blob list through small rows, large rows, and grid", async () => {
  const { view } = await renderBlobBrowser();

  // The checkbox the switch replaces is gone.
  expect(view.queryByRole("checkbox")).toBeNull();
  expect(screenOf(view).getAttribute("data-item-view")).toBe("rows");
  expect(
    view
      .getByRole("button", { name: "blob-1" })
      .querySelector(".explorer-blob-browser-thumb-icon path")
      ?.getAttribute("d"),
  ).toBe(fileTextIconPath("regular"));

  // Each click moves to the view the button named, and stores it.
  fireEvent.click(
    view.getByRole("button", {
      name: BLOB_LIST_LABELS.itemViewSwitchToLargeRows,
    }),
  );
  expect(localStorage.getItem(STORAGE_KEY)).toBe("large-rows");
  expect(screenOf(view).getAttribute("data-item-view")).toBe("large-rows");
  expect(
    view
      .getByRole("button", { name: "blob-1" })
      .querySelector(".explorer-blob-browser-thumb-icon path")
      ?.getAttribute("d"),
  ).toBe(fileTextIconPath("light"));
  const table = view.getByRole("table", { name: BLOB_LIST_LABELS.title });
  expect(
    table
      .closest<HTMLElement>(".explorer-blob-browser-table-wrap")
      ?.style.getPropertyValue("--mini-app-virtual-row-height"),
  ).toBe("96px");

  fireEvent.click(
    view.getByRole("button", { name: BLOB_LIST_LABELS.itemViewSwitchToGrid }),
  );
  await act(async () => undefined);
  expect(localStorage.getItem(STORAGE_KEY)).toBe("grid");
  expect(view.queryByRole("table")).toBeNull();
  const grid = view.getByRole("list", { name: BLOB_LIST_LABELS.title });
  expect(grid.children).toHaveLength(2);
  expect(
    view
      .getByRole("button", { name: "file-1" })
      .querySelector(".explorer-blob-browser-thumb-icon path")
      ?.getAttribute("d"),
  ).toBe(fileTextIconPath("light"));
  // The grid keeps sorting in its pinned header.
  expect(
    view.getByRole("combobox", {
      name: new RegExp(`^${BLOB_LIST_LABELS.sortMenuLabel}: `),
    }),
  ).toBeTruthy();

  fireEvent.click(
    view.getByRole("button", { name: BLOB_LIST_LABELS.itemViewSwitchToRows }),
  );
  await act(async () => undefined);
  expect(localStorage.getItem(STORAGE_KEY)).toBe("rows");
  expect(
    view.getByRole("table", { name: BLOB_LIST_LABELS.title }),
  ).toBeTruthy();
});

test("the grid fetches whole lines of the tiles its measured frame fits", async () => {
  // A 390px frame fits three tiles across.
  mockFrameWidth(390);
  localStorage.setItem(STORAGE_KEY, "grid");
  const { requests } = await renderBlobBrowser();

  // The window's minimum of 24 lines, three blobs each.
  expect(requests.at(-1)).toEqual({ limit: 72, offset: 0 });
});

test("a grid tile opens the blob, and the open blob takes the switch off the toolbar", async () => {
  localStorage.setItem(STORAGE_KEY, "grid");
  const { view } = await renderBlobBrowser();

  fireEvent.click(view.getByRole("button", { name: "file-2" }));

  expect(await view.findByText("Blob Metadata")).toBeTruthy();
  expect(
    view.queryByRole("button", { name: BLOB_LIST_LABELS.itemViewSwitchToRows }),
  ).toBeNull();
});

test("a pick in the grid takes an image tile and disables the rest", async () => {
  localStorage.setItem(STORAGE_KEY, "grid");
  const picked: Array<string | null> = [];
  const { view } = await renderBlobBrowser({
    onPickBlob: (blob) => picked.push(blob.blobId),
  });

  // The pick surface carries the same switch.
  expect(
    view.getByRole("button", { name: BLOB_LIST_LABELS.itemViewSwitchToRows }),
  ).toBeTruthy();

  const textTile = view.getByRole("button", { name: "file-1" });
  expect((textTile as HTMLButtonElement).disabled).toBe(true);
  // The hint rides on a wrapper, since a disabled button may not show a title.
  expect(textTile.parentElement?.getAttribute("title")).toBe(
    BLOB_LIST_LABELS.pickUnavailableHint,
  );
  fireEvent.click(textTile);
  expect(picked).toEqual([]);

  fireEvent.click(view.getByRole("button", { name: "file-2" }));
  expect(picked).toEqual(["blob-2"]);
});

test("ArrowDown and ArrowUp move between the blob search box and the list, grid, or pick surface", async () => {
  const { view } = await renderBlobBrowser();
  const input = view.getByRole("textbox", {
    name: BLOB_LIST_LABELS.searchPlaceholder,
  });
  const firstRow = view.getByRole("button", { name: "blob-1" });
  const secondRow = view.getByRole("button", { name: "blob-2" });

  expect(fireEvent.keyDown(input, { key: "ArrowDown" })).toBe(false);
  expect(document.activeElement).toBe(firstRow);

  fireEvent.keyDown(firstRow, { key: "ArrowDown" });
  expect(document.activeElement).toBe(secondRow);

  fireEvent.keyDown(secondRow, { key: "ArrowUp" });
  expect(document.activeElement).toBe(firstRow);

  expect(fireEvent.keyDown(firstRow, { key: "ArrowUp" })).toBe(false);
  expect(document.activeElement).toBe(input);

  view.unmount();

  // In grid pick mode, file-1 is disabled so ArrowDown enters file-2 and ArrowUp exits to search.
  mockFrameWidth(390);
  localStorage.setItem(STORAGE_KEY, "grid");
  const pick = await renderBlobBrowser({ onPickBlob: () => undefined });
  const pickInput = pick.view.getByRole("textbox", {
    name: BLOB_LIST_LABELS.searchPlaceholder,
  });
  const imageTile = pick.view.getByRole("button", { name: "file-2" });
  expect(fireEvent.keyDown(pickInput, { key: "ArrowDown" })).toBe(false);
  expect(document.activeElement).toBe(imageTile);
  expect(fireEvent.keyDown(imageTile, { key: "ArrowUp" })).toBe(false);
  expect(document.activeElement).toBe(pickInput);
});
