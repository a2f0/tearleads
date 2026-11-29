import { describe, expect, test } from "bun:test";
import {
  type ContainerNode,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import {
  documentSummaryToFavoriteRow,
  isHiddenFavoriteDocumentKind,
  resolveFavoriteItemRows,
  sortFavoriteItemRows,
} from "./favoritesItemModel";

const folderA: ContainerNode = {
  createdAt: "2026-01-01T00:00:00.000Z",
  icon: "briefcase",
  id: "folder-a",
  kind: "container",
  name: "Work",
  organizationId: "org-1",
  parentId: "root",
  syncState: syncedContainerDocumentObjectSyncState,
  updatedAt: "2026-02-01T00:00:00.000Z",
};

const folderB: ContainerNode = {
  ...folderA,
  createdAt: "2026-01-05T00:00:00.000Z",
  id: "folder-b",
  name: "alpha",
  updatedAt: "2026-01-10T00:00:00.000Z",
};

const noteRow = documentSummaryToFavoriteRow({
  containerId: "folder-a",
  summary: {
    containerId: "folder-a",
    createdAt: "2026-01-02T00:00:00.000Z",
    documentId: "remote-note",
    documentKind: "note",
    id: "doc-note",
    title: "Beta Note",
    updatedAt: "2026-03-01T00:00:00.000Z",
  },
  syncState: syncedContainerDocumentObjectSyncState,
});

const selfContactRow = documentSummaryToFavoriteRow({
  containerId: "contacts",
  summary: {
    containerId: "contacts",
    createdAt: "2026-01-03T00:00:00.000Z",
    documentId: null,
    documentKind: "contact",
    id: "self-contact-local",
    title: "Untitled contact",
    updatedAt: "2026-02-15T00:00:00.000Z",
  },
  syncState: null,
});

describe("favoritesItemModel", () => {
  test("resolves containers and documents while omitting missing items", () => {
    const rows = resolveFavoriteItemRows({
      documentsByLocalId: new Map([
        [noteRow.localId, noteRow],
        [selfContactRow.localId, selfContactRow],
      ]),
      favorites: [
        { addedAt: "2026-01-01T00:00:00Z", id: "folder-a", kind: "container" },
        {
          addedAt: "2026-01-02T00:00:00Z",
          id: "missing-folder",
          kind: "container",
        },
        { addedAt: "2026-01-03T00:00:00Z", id: "doc-note", kind: "document" },
        {
          addedAt: "2026-01-04T00:00:00Z",
          id: "missing-doc",
          kind: "document",
        },
      ],
      nodesById: new Map([
        [folderA.id, folderA],
        [folderB.id, folderB],
      ]),
    });

    expect(rows.map((row) => row.name)).toEqual(["Work", "Beta Note"]);
  });

  test("sorts by name (folders first), type, created, and modified", () => {
    const rows = resolveFavoriteItemRows({
      documentsByLocalId: new Map([
        [noteRow.localId, noteRow],
        [selfContactRow.localId, selfContactRow],
      ]),
      favorites: [
        { addedAt: "", id: "doc-note", kind: "document" },
        { addedAt: "", id: "folder-a", kind: "container" },
        { addedAt: "", id: "self-contact-local", kind: "document" },
        { addedAt: "", id: "folder-b", kind: "container" },
      ],
      nodesById: new Map([
        [folderA.id, folderA],
        [folderB.id, folderB],
      ]),
    });

    const displayCtx = {
      currentSelfContactLocalId: "self-contact-local",
      currentSigningFingerprint: null,
      currentUserId: null,
    };

    expect(
      sortFavoriteItemRows(
        rows,
        { direction: "asc", key: "name" },
        displayCtx,
      ).map((row) => (row.itemKind === "container" ? row.id : row.localId)),
    ).toEqual(["folder-b", "folder-a", "doc-note", "self-contact-local"]);

    expect(
      sortFavoriteItemRows(
        rows,
        { direction: "asc", key: "type" },
        displayCtx,
      ).map((row) => (row.itemKind === "container" ? row.id : row.localId)),
    ).toEqual(["self-contact-local", "folder-b", "folder-a", "doc-note"]);

    expect(
      sortFavoriteItemRows(
        rows,
        { direction: "desc", key: "modified" },
        displayCtx,
      ).map((row) => (row.itemKind === "container" ? row.id : row.localId)),
    ).toEqual(["doc-note", "self-contact-local", "folder-a", "folder-b"]);

    expect(
      sortFavoriteItemRows(
        rows,
        { direction: "asc", key: "created" },
        displayCtx,
      ).map((row) => (row.itemKind === "container" ? row.id : row.localId)),
    ).toEqual(["folder-a", "doc-note", "self-contact-local", "folder-b"]);
  });

  test("keeps createdAt null when summary omits createdAt and flags hidden kinds", () => {
    const row = documentSummaryToFavoriteRow({
      containerId: "folder-a",
      summary: {
        containerId: "folder-a",
        documentId: null,
        documentKind: "note",
        id: "doc-no-created",
        title: "No Created Date",
        updatedAt: "2026-03-01T00:00:00.000Z",
      },
      syncState: null,
    });
    expect(row.createdAt).toBeNull();
    expect(row.icon).toBeNull();
    expect(row.updatedAt).toBe("2026-03-01T00:00:00.000Z");

    const customIconRow = documentSummaryToFavoriteRow({
      containerId: "folder-a",
      summary: {
        containerId: "folder-a",
        documentId: null,
        documentKind: "note",
        icon: "rocket-launch",
        id: "doc-custom-icon",
        title: "Custom Icon",
        updatedAt: "2026-03-01T00:00:00.000Z",
      },
      syncState: null,
    });
    expect(customIconRow.icon).toBe("rocket-launch");

    expect(isHiddenFavoriteDocumentKind("organization_profile")).toBe(true);
    expect(isHiddenFavoriteDocumentKind("note")).toBe(false);
    expect(isHiddenFavoriteDocumentKind(undefined)).toBe(false);
  });
});
