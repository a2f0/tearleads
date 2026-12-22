import { afterEach, describe, expect, test } from "bun:test";
import {
  type ContainerNode,
  type DocumentSearchResultRow,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { createRef } from "react";
import { NoteIcon } from "../../../components/icons/themedIcons";
import { focusSearchQueryInput } from "./focusSearchQueryInput";
import { SearchResultGrid } from "./SearchResultGrid";
import { SearchResultTable } from "./SearchResultTable";
import { SEARCH_HIDDEN_COLUMNS_STORAGE_KEY } from "./searchResultColumns";

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

const ROOT_NODE: ContainerNode = {
  createdAt: "2026-01-01T00:00:00.000Z",
  effectiveAccessLevel: "admin",
  icon: null,
  id: "root-folder",
  kind: "container",
  metadataDocumentId: null,
  name: "Home",
  organizationId: "org-1",
  parentId: null,
  syncState: syncedContainerDocumentObjectSyncState,
  systemSlot: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const NOTE_ROW: DocumentSearchResultRow = {
  containerId: "root-folder",
  documentId: "remote-1",
  documentKind: "note",
  icon: null,
  itemKind: "document",
  linkedContainerCount: 1,
  localId: "doc-note",
  matchSource: "word",
  snippet: {
    field: "body",
    segments: [{ highlighted: false, text: "Quarterly notes" }],
  },
  syncState: syncedContainerDocumentObjectSyncState,
  title: "Q4 Notes",
  titleSegments: [{ highlighted: false, text: "Q4 Notes" }],
  updatedAt: "2026-02-01T12:00:00.000Z",
};

const CONTACT_ROW: DocumentSearchResultRow = {
  ...NOTE_ROW,
  documentId: "remote-2",
  documentKind: "contact",
  localId: "doc-contact",
  snippet: null,
  title: "Ada Lovelace",
  titleSegments: [{ highlighted: false, text: "Ada Lovelace" }],
};

const NODES_BY_ID = new Map<string, ContainerNode>([[ROOT_NODE.id, ROOT_NODE]]);

function noteIconPath(weight: "light" | "regular"): string | null {
  const probe = render(<NoteIcon weight={weight} />);
  const d = probe.container.querySelector("path")?.getAttribute("d") ?? null;
  probe.unmount();
  return d;
}

function renderSearchTable(params: {
  compact: boolean;
  matchCount?: number | undefined;
  rowHeight: number;
  rows: ReadonlyArray<DocumentSearchResultRow>;
  view: "large-rows" | "rows";
}) {
  return render(
    <SearchResultTable
      avatarUrlByLocalId={{}}
      compact={params.compact}
      contextRowKey={null}
      frameRef={createRef<HTMLDivElement>()}
      isSearching={false}
      matchCount={params.matchCount}
      nodesById={NODES_BY_ID}
      onOpenContainer={() => undefined}
      onOpenDocument={() => undefined}
      onRowContextMenu={() => undefined}
      onSort={() => undefined}
      online
      rowHeight={params.rowHeight}
      rowOffset={0}
      rows={params.rows}
      sort={{ direction: "asc", key: "relevance" }}
      totalCount={params.rows.length}
      view={params.view}
    />,
  );
}

describe("SearchResult item views", () => {
  test("regular wide rows apply shared inline icon, avatar, folder icon, and centered summary classes", () => {
    // Opt into the Folder and Sync columns (hidden by default) so we also
    // verify the folder icon and the sync badge.
    globalThis.localStorage.setItem(SEARCH_HIDDEN_COLUMNS_STORAGE_KEY, "[]");
    const view = renderSearchTable({
      compact: false,
      rowHeight: 56,
      rows: [NOTE_ROW, CONTACT_ROW],
      view: "rows",
    });

    const frame = view.container.querySelector(".search-item-table-wrap");
    expect(frame?.getAttribute("data-item-view")).toBe("rows");

    const noteButton = view.container.querySelector(
      '[data-document-local-id="doc-note"]',
    );
    expect(noteButton?.classList.contains("mini-app-item-row-button")).toBe(
      true,
    );
    expect(noteButton?.querySelector(".mini-app-item-summary")).not.toBeNull();
    expect(
      noteButton?.querySelector(".mini-app-item-summary-copy"),
    ).not.toBeNull();

    const noteGlyph = noteButton?.querySelector(".mini-app-item-icon");
    expect(noteGlyph?.classList.contains("mini-app-item-icon--inline")).toBe(
      true,
    );
    expect(noteGlyph?.querySelector("path")?.getAttribute("d")).toBe(
      noteIconPath("regular"),
    );

    const contactButton = view.container.querySelector(
      '[data-document-local-id="doc-contact"]',
    );
    const contactAvatar = contactButton?.querySelector(".document-avatar");
    expect(
      contactAvatar?.classList.contains("mini-app-item-avatar--inline"),
    ).toBe(true);

    const folderCell = view.container.querySelector(".search-result-folder");
    expect(folderCell?.classList.contains("mini-app-item-row-name")).toBe(true);
    const folderGlyph = folderCell?.querySelector("svg");
    expect(folderGlyph?.classList.contains("mini-app-item-icon")).toBe(true);
    expect(folderGlyph?.classList.contains("mini-app-item-icon--inline")).toBe(
      true,
    );
    expect(folderCell?.querySelector(".mini-app-item-thumb")).toBeNull();

    const syncBadge = view.container.querySelector(".search-sync-badge");
    expect(syncBadge?.classList.contains("mini-app-item-sync-badge")).toBe(
      true,
    );
  });

  test("dense folded rows say everything in two lines", () => {
    const view = renderSearchTable({
      compact: true,
      rowHeight: 56,
      rows: [NOTE_ROW, CONTACT_ROW],
      view: "rows",
    });
    const copyLines = (localId: string) =>
      Array.from(
        view.container.querySelector(
          `[data-document-local-id="${localId}"] .search-result-copy`,
        )?.children ?? [],
      );

    // The title shares its line with the folder; the matching text has its own.
    // The type, which the glyph draws, is left to assistive tech.
    const [title, snippet, ...rest] = copyLines("doc-note");
    expect(title?.querySelector(".search-result-title")?.textContent).toBe(
      "Q4 Notes",
    );
    expect(
      title?.querySelector(".search-result-folder-name")?.textContent,
    ).toBe("Home");
    expect(snippet?.textContent).toBe("Quarterly notes");
    expect(rest.map((line) => line.className)).toEqual([
      "mini-app-compact-table-field-label",
    ]);
    expect(rest[0]?.textContent).toBe("Note");

    // Without matching text, the type is worth the line.
    expect(copyLines("doc-contact").map((line) => line.textContent)).toEqual([
      "Ada LovelaceHome",
      "Contact",
    ]);
  });

  test("large folded rows have the height to keep a line for each detail", () => {
    const view = renderSearchTable({
      compact: true,
      rowHeight: 96,
      rows: [NOTE_ROW],
      view: "large-rows",
    });
    const copy = view.container.querySelector(".search-result-copy");
    expect(
      Array.from(copy?.children ?? [], (line) => line.textContent),
    ).toEqual(["Q4 Notes", "Quarterly notes", "Home·Note"]);
  });

  test("a folded list counts its matches in the sort header when asked to", () => {
    const matchCount = (count: number | undefined) => {
      const view = renderSearchTable({
        compact: true,
        matchCount: count,
        rowHeight: 56,
        rows: [NOTE_ROW],
        view: "rows",
      });
      const text = view.container.querySelector(
        "thead .search-result-count",
      )?.textContent;
      view.unmount();
      return text;
    };

    expect(matchCount(12)).toBe("12 matches");
    expect(matchCount(undefined)).toBeUndefined();
  });

  test("regular compact rows use shared summary visual and icon classes", () => {
    const view = renderSearchTable({
      compact: true,
      rowHeight: 56,
      rows: [NOTE_ROW, CONTACT_ROW],
      view: "rows",
    });

    const noteButton = view.container.querySelector(
      '[data-document-local-id="doc-note"]',
    );
    expect(
      noteButton?.querySelector(".mini-app-item-summary-visual--summary"),
    ).not.toBeNull();
    const noteGlyph = noteButton?.querySelector(".mini-app-item-icon");
    expect(noteGlyph?.classList.contains("mini-app-item-icon--summary")).toBe(
      true,
    );

    const contactAvatar = view.container.querySelector(
      '[data-document-local-id="doc-contact"] .document-avatar',
    );
    expect(
      contactAvatar?.classList.contains("mini-app-item-avatar--summary"),
    ).toBe(true);
  });

  test("large rows use the shared thumbnail, centered summary layout, and a large-row folder icon", () => {
    // Opt into the Folder column (hidden by default).
    globalThis.localStorage.setItem(
      SEARCH_HIDDEN_COLUMNS_STORAGE_KEY,
      JSON.stringify(["sync"]),
    );
    const view = renderSearchTable({
      compact: false,
      rowHeight: 96,
      rows: [NOTE_ROW],
      view: "large-rows",
    });

    const frame = view.container.querySelector<HTMLElement>(
      ".search-item-table-wrap",
    );
    expect(frame?.getAttribute("data-item-view")).toBe("large-rows");
    expect(frame?.style.getPropertyValue("--mini-app-virtual-row-height")).toBe(
      "96px",
    );

    const noteButton = view.container.querySelector(
      '[data-document-local-id="doc-note"]',
    );
    expect(noteButton?.querySelector(".mini-app-item-summary")).not.toBeNull();
    const thumb = noteButton?.querySelector(".mini-app-item-thumb");
    expect(thumb).not.toBeNull();
    const noteGlyph = thumb?.querySelector(".mini-app-item-icon");
    expect(noteGlyph?.classList.contains("mini-app-item-icon--inline")).toBe(
      false,
    );
    expect(noteGlyph?.querySelector("path")?.getAttribute("d")).toBe(
      noteIconPath("light"),
    );

    // The folder's glyph takes the same large-row square as the document's.
    const folderThumb = view.container.querySelector(
      ".search-result-folder > .mini-app-item-thumb",
    );
    expect(folderThumb).not.toBeNull();
    const folderGlyph = folderThumb?.querySelector("svg");
    expect(folderGlyph?.classList.contains("mini-app-item-icon")).toBe(true);
    expect(folderGlyph?.classList.contains("mini-app-item-icon--inline")).toBe(
      false,
    );
    expect(folderGlyph?.getAttribute("data-icon")).toBe("folder");
    expect(folderGlyph?.getAttribute("data-container-icon")).toBeNull();
  });

  test("grid tiles use the shared item-view thumbnail and light-stroke icon", () => {
    const view = render(
      <SearchResultGrid
        avatarUrlByLocalId={{}}
        columns={3}
        contextRowKey={null}
        frameRef={createRef<HTMLDivElement>()}
        isSearching={false}
        onOpenContainer={() => undefined}
        onOpenDocument={() => undefined}
        onRowContextMenu={() => undefined}
        onSort={() => undefined}
        rowHeight={136}
        rowOffset={0}
        rows={[NOTE_ROW]}
        sort={{ direction: "asc", key: "relevance" }}
        totalCount={1}
      />,
    );

    const frame = view.container.querySelector(".search-item-grid-frame");
    expect(frame?.getAttribute("data-item-view")).toBe("grid");

    const tile = view.container.querySelector(
      '[data-document-local-id="doc-note"]',
    );
    const visual = tile?.querySelector(
      ".mini-app-item-thumb.mini-app-item-tile-visual",
    );
    expect(visual).not.toBeNull();
    const noteGlyph = visual?.querySelector(".mini-app-item-icon");
    expect(noteGlyph?.querySelector("path")?.getAttribute("d")).toBe(
      noteIconPath("light"),
    );
  });

  test("grid tiles invoke onFocusSearch on ArrowUp from the top row", () => {
    let focusedSearch = 0;
    const view = render(
      <SearchResultGrid
        avatarUrlByLocalId={{}}
        columns={3}
        contextRowKey={null}
        frameRef={createRef<HTMLDivElement>()}
        isSearching={false}
        onFocusSearch={() => {
          focusedSearch += 1;
          return true;
        }}
        onOpenContainer={() => undefined}
        onOpenDocument={() => undefined}
        onRowContextMenu={() => undefined}
        onSort={() => undefined}
        rowHeight={136}
        rowOffset={0}
        rows={[NOTE_ROW, CONTACT_ROW]}
        sort={{ direction: "asc", key: "relevance" }}
        totalCount={2}
      />,
    );

    const secondTile = view.container.querySelector<HTMLElement>(
      '[data-document-local-id="doc-contact"]',
    );
    secondTile?.focus();
    expect(
      secondTile && fireEvent.keyDown(secondTile, { key: "ArrowUp" }),
    ).toBe(false);
    expect(focusedSearch).toBe(1);
  });

  test("focusSearchQueryInput rejects null or disabled inputs and places the caret at the end", () => {
    expect(focusSearchQueryInput(null)).toBe(false);
    const view = render(
      <div>
        <input aria-label="Disabled search" defaultValue="abc" disabled />
        <input aria-label="Enabled search" defaultValue="hello" />
      </div>,
    );
    const disabled = view.getByRole("textbox", {
      name: "Disabled search",
    }) as HTMLInputElement;
    const enabled = view.getByRole("textbox", {
      name: "Enabled search",
    }) as HTMLInputElement;
    expect(focusSearchQueryInput(disabled)).toBe(false);
    expect(focusSearchQueryInput(enabled)).toBe(true);
    expect(document.activeElement).toBe(enabled);
    expect(enabled.selectionStart).toBe(5);
  });
});
