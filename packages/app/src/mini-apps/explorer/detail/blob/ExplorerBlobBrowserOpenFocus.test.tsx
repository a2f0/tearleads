import { afterEach, expect, spyOn, test } from "bun:test";
import type { BlobInfo, BlobStore } from "@tearleads/client-sdk";
import {
  Menu,
  MenuItem,
  useWindowBackActionValue,
  WindowMenuProvider,
} from "@tearleads/windowing";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import {
  MiniAppTabList,
  MiniAppTabPanel,
} from "../../../../components/mini-app/layout/MiniAppTabs";
import { BlobPickSurface } from "../../../shared/blob-pick/blob-list/BlobListScreen";
import { BLOB_LIST_LABELS } from "../../../shared/blob-pick/blob-list/blobListLabels";
import type { BlobBrowserRoute } from "../../../shared/blob-pick/blob-list/blobListState";
import { ExplorerBlobBrowserPanel } from "./ExplorerBlobBrowserPanel";

afterEach(cleanup);

const BLOB_STORE: BlobStore = {
  deleteBytes: async () => undefined,
  openByteSource: async () => null,
  readBytes: async () => null,
  writeByteSource: async () => undefined,
  writeBytes: async () => undefined,
};

const ROWS: BlobInfo[] = ["1", "2"].map((id) => ({
  blobId: `blob-${id}`,
  byteLength: 1,
  createdAt: null,
  documentCount: 1,
  key: `blob:blob-${id}`,
  mimeType: "text/plain",
  name: `file-${id}`,
  organizationId: null,
  referenceCount: 0,
  references: [],
  storageKey: `storage-${id}`,
  updatedAt: "2026-05-17T00:00:00.000Z",
}));

const LIST_ROUTE: BlobBrowserRoute = { blobId: null, storageKey: null };

const loadBlobInfo = async () => ({ rows: ROWS, totalCount: ROWS.length });

function BlobBrowser(props: { route?: BlobBrowserRoute | undefined }) {
  return (
    <ExplorerBlobBrowserPanel
      blobStore={BLOB_STORE}
      loadBlobInfo={loadBlobInfo}
      nodes={[]}
      online
      onCancelBlobPick={() => undefined}
      openDocumentInfoRoute={() => undefined}
      route={props.route ?? LIST_ROUTE}
      selectDocumentProjection={() => undefined}
    />
  );
}

function BackProbe() {
  const back = useWindowBackActionValue();
  return back ? (
    <button type="button" onClick={back.onClick}>
      {back.label}
    </button>
  ) : null;
}

const TABS = [
  { id: "sync", label: "Sync" },
  { id: "blobs", label: "Blobs" },
  { id: "outgoing", label: "Outgoing" },
] as const;

// The hub's tab strip around the blob browser.
function Hub() {
  const [tab, setTab] = useState<(typeof TABS)[number]["id"]>("sync");
  return (
    <>
      <MiniAppTabList
        activeTab={tab}
        idPrefix="hub"
        label="Hub"
        onSelect={setTab}
        tabs={TABS}
      />
      <MiniAppTabPanel activeTab={tab} idPrefix="hub">
        {tab === "blobs" ? <BlobBrowser /> : null}
      </MiniAppTabPanel>
    </>
  );
}

// A window's File menu that opens the blob browser and closes itself.
function MenuHost() {
  const [status, setStatus] = useState<"closed" | "menu" | "blobs">("closed");
  return (
    <>
      <button type="button" onClick={() => setStatus("menu")}>
        File
      </button>
      {status === "menu" ? (
        <Menu
          direction="down"
          onClose={() => setStatus("closed")}
          position={{ x: 0, y: 0 }}
        >
          <MenuItem label="Blob Browser" onClick={() => setStatus("blobs")} />
        </Menu>
      ) : null}
      {status === "blobs" ? <BlobBrowser /> : null}
    </>
  );
}

// Explorer's window, which stays hidden until it is laid out.
function ExplorerWindow(props: { hidden: boolean }) {
  return (
    <WindowMenuProvider>
      <section
        data-keyboard-pane-host="true"
        data-testid="window"
        style={props.hidden ? { visibility: "hidden" } : undefined}
        tabIndex={-1}
      >
        <BlobBrowser />
      </section>
    </WindowMenuProvider>
  );
}

function focusOpener(attributes: Record<string, string> = {}) {
  const container = document.createElement("div");
  for (const [name, value] of Object.entries(attributes)) {
    container.setAttribute(name, value);
  }
  const opener = document.createElement("button");
  container.append(opener);
  document.body.append(container);
  opener.focus();
  return { opener, remove: () => container.remove() };
}

async function renderSettled(element: React.ReactElement) {
  const view = render(<WindowMenuProvider>{element}</WindowMenuProvider>);
  await act(async () => undefined);
  return view;
}

function searchBox(view: ReturnType<typeof render>) {
  return view.getByRole("textbox", {
    name: BLOB_LIST_LABELS.searchPlaceholder,
  });
}

test("opening the blob browser focuses its search box, so arrows and Enter open a blob, and Back returns to the box", async () => {
  const view = await renderSettled(
    <>
      <BlobBrowser />
      <BackProbe />
    </>,
  );
  const input = searchBox(view);
  expect(document.activeElement).toBe(input);

  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(view.getByRole("button", { name: "blob-1" }), {
    key: "ArrowDown",
  });
  const second = view.getByRole("button", { name: "blob-2" });
  expect(document.activeElement).toBe(second);
  fireEvent.keyDown(second, { key: "Enter" });
  await act(async () => undefined);
  expect(view.getByText("Blob Metadata")).toBeTruthy();

  const back = view.getByRole("button", { name: "Back" });
  back.focus();
  fireEvent.click(back);
  await act(async () => undefined);
  expect(document.activeElement).toBe(searchBox(view));
});

test("clicking the Blob Browser tab hands focus to the box", async () => {
  const view = await renderSettled(<Hub />);
  const tab = view.getByRole("tab", { name: "Blobs" });
  // Browsers focus a clicked tab without `:focus-visible`; happy-dom treats
  // every focus as visible.
  const matches = tab.matches.bind(tab);
  spyOn(tab, "matches").mockImplementation(
    ((selector: string) =>
      selector !== ":focus-visible" && matches(selector)) as typeof tab.matches,
  );
  tab.focus();
  fireEvent.click(tab);
  await act(async () => undefined);
  expect(document.activeElement).toBe(searchBox(view));
});

test("arrowing across the hub's tabs passes the Blob Browser without getting caught in its box", async () => {
  const view = await renderSettled(<Hub />);
  const sync = view.getByRole("tab", { name: "Sync" });
  sync.focus();
  fireEvent.keyDown(sync, { key: "ArrowRight" });
  await act(async () => undefined);
  const blobs = view.getByRole("tab", { name: "Blobs" });
  expect(searchBox(view)).toBeTruthy();
  expect(document.activeElement).toBe(blobs);

  fireEvent.keyDown(blobs, { key: "ArrowRight" });
  expect(document.activeElement).toBe(
    view.getByRole("tab", { name: "Outgoing" }),
  );
});

test("opening from a menu leaves focus in the box, not back on the menu's trigger", async () => {
  const view = await renderSettled(<MenuHost />);
  const trigger = view.getByRole("button", { name: "File" });
  trigger.focus();
  fireEvent.click(trigger);
  await act(async () => undefined);
  const item = view.getByText("Blob Browser");
  expect(document.activeElement).not.toBe(trigger);
  fireEvent.click(item);
  await act(async () => undefined);
  expect(document.activeElement).toBe(searchBox(view));
});

test("a deep link to one blob leaves focus alone while its list loads", async () => {
  const { opener, remove } = focusOpener();
  try {
    await renderSettled(
      <BlobBrowser route={{ blobId: null, storageKey: "storage-1" }} />,
    );
    expect(document.activeElement).toBe(opener);
  } finally {
    remove();
  }
});

test("a window that opens on the blob browser focuses the box once the window shows", async () => {
  const { opener, remove } = focusOpener({ "data-keyboard-pane-host": "true" });
  // Even a tab of that other window: only the box's own strip keeps focus.
  opener.setAttribute("role", "tab");
  try {
    const view = render(<ExplorerWindow hidden />);
    await act(async () => undefined);
    expect(document.activeElement).toBe(opener);

    view.rerender(<ExplorerWindow hidden={false} />);
    act(() => view.getByTestId("window").focus());
    expect(document.activeElement).toBe(searchBox(view));
  } finally {
    remove();
  }
});

test("focus in another window or a dialog stays there", async () => {
  for (const attributes of [
    { "data-keyboard-pane-host": "true" },
    { role: "dialog" },
  ]) {
    const { opener, remove } = focusOpener(attributes);
    try {
      const view = render(<ExplorerWindow hidden={false} />);
      await act(async () => undefined);
      expect(document.activeElement).toBe(opener);
      // Nor does the box wait for a later click into its window.
      const host = view.getByTestId("window");
      act(() => host.focus());
      expect(document.activeElement).toBe(host);
    } finally {
      cleanup();
      remove();
    }
  }
});

test("choosing a blob for a document starts in the search box", async () => {
  const view = await renderSettled(
    <BlobPickSurface
      blobStore={BLOB_STORE}
      loadBlobInfo={loadBlobInfo}
      onCancel={() => undefined}
      online
      onPickBlob={() => undefined}
      slotAccept="image"
      slotLabel="Front Image"
    />,
  );
  expect(document.activeElement).toBe(searchBox(view));
});

test("a touch-first device opens the blob browser without raising the keyboard", async () => {
  const matchMedia = spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        addEventListener: () => undefined,
        matches: query === "(pointer: coarse)",
        media: query,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  );
  try {
    const view = await renderSettled(<BlobBrowser />);
    expect(document.activeElement).not.toBe(searchBox(view));
  } finally {
    matchMedia.mockRestore();
  }
});
