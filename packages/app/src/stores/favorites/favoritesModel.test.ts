import { describe, expect, test } from "bun:test";
import {
  addFavoriteRecord,
  hasFavorite,
  parseFavoriteRecords,
  removeFavoriteRecord,
  toggleFavoriteRecord,
} from "./favoritesModel";

describe("favoritesModel", () => {
  test("adds, checks, toggles, and removes containers and documents idempotently", () => {
    const folderTarget = {
      containerId: "folder-1",
      kind: "container",
    } as const;
    const docTarget = { kind: "document", localId: "doc-1" } as const;

    const withFolder = addFavoriteRecord(
      [],
      folderTarget,
      "2026-01-01T00:00:00Z",
    );
    expect(withFolder).toEqual([
      {
        addedAt: "2026-01-01T00:00:00Z",
        id: "folder-1",
        kind: "container",
      },
    ]);
    expect(hasFavorite(withFolder, folderTarget)).toBe(true);
    expect(hasFavorite(withFolder, docTarget)).toBe(false);
    // Adding an already-present target returns the exact same array reference.
    expect(addFavoriteRecord(withFolder, folderTarget)).toBe(withFolder);

    const withBoth = toggleFavoriteRecord(
      withFolder,
      docTarget,
      "2026-01-02T00:00:00Z",
    );
    expect(withBoth).toHaveLength(2);
    expect(hasFavorite(withBoth, docTarget)).toBe(true);

    const removedFolder = toggleFavoriteRecord(withBoth, folderTarget);
    expect(removedFolder).toEqual([
      {
        addedAt: "2026-01-02T00:00:00Z",
        id: "doc-1",
        kind: "document",
      },
    ]);

    expect(removeFavoriteRecord(removedFolder, folderTarget)).toBe(
      removedFolder,
    );
  });

  test("parseFavoriteRecords drops malformed entries and deduplicates by kind and id", () => {
    expect(parseFavoriteRecords(null)).toEqual([]);
    expect(parseFavoriteRecords("not json")).toEqual([]);
    expect(parseFavoriteRecords('{"kind":"container","id":"x"}')).toEqual([]);

    const parsed = parseFavoriteRecords(
      JSON.stringify([
        null,
        { id: "", kind: "container" },
        { id: "bad-kind", kind: "blob" },
        { addedAt: "2026-01-01T00:00:00Z", id: "folder-1", kind: "container" },
        { addedAt: "2026-01-02T00:00:00Z", id: "folder-1", kind: "container" },
        { id: "doc-1", kind: "document" },
      ]),
    );

    expect(parsed).toEqual([
      {
        addedAt: "2026-01-01T00:00:00Z",
        id: "folder-1",
        kind: "container",
      },
      {
        addedAt: "",
        id: "doc-1",
        kind: "document",
      },
    ]);
  });
});
