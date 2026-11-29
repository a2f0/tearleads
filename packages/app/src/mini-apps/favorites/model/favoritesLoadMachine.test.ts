import { describe, expect, test } from "bun:test";
import { syncedContainerDocumentObjectSyncState } from "@tearleads/client-sdk";
import type { FavoriteDocumentRow } from "./favoritesItemModel";
import {
  INITIAL_FAVORITES_DOCUMENT_LOAD_STATE,
  transitionFavoritesDocumentLoadState,
} from "./favoritesLoadMachine";

const docRow: FavoriteDocumentRow = {
  containerId: "folder-1",
  createdAt: "2026-01-01T00:00:00.000Z",
  documentId: "remote-1",
  documentKind: "note",
  itemKind: "document",
  localId: "doc-1",
  name: "Roadmap",
  syncState: syncedContainerDocumentObjectSyncState,
  updatedAt: "2026-01-02T00:00:00.000Z",
};

describe("favoritesLoadMachine", () => {
  test("tracks initial load, stale-while-revalidate refresh, and rejects stale request ids", () => {
    const loading1 = transitionFavoritesDocumentLoadState(
      INITIAL_FAVORITES_DOCUMENT_LOAD_STATE,
      { requestId: 1, type: "start" },
    );
    expect(loading1.status).toBe("loading");
    if (loading1.status === "loading") {
      expect(loading1.hasSettled).toBe(false);
    }

    const ready1 = transitionFavoritesDocumentLoadState(loading1, {
      documentsByLocalId: new Map([[docRow.localId, docRow]]),
      requestId: 1,
      type: "resolve",
    });
    expect(ready1.status).toBe("ready");
    expect(ready1.documentsByLocalId.size).toBe(1);

    const loading2 = transitionFavoritesDocumentLoadState(ready1, {
      requestId: 2,
      type: "start",
    });
    expect(loading2.status).toBe("loading");
    if (loading2.status === "loading") {
      expect(loading2.hasSettled).toBe(true);
      expect(loading2.documentsByLocalId.size).toBe(1);
    }

    // Stale completion for request 1 is ignored.
    expect(
      transitionFavoritesDocumentLoadState(loading2, {
        documentsByLocalId: new Map(),
        requestId: 1,
        type: "resolve",
      }),
    ).toBe(loading2);

    const failed2 = transitionFavoritesDocumentLoadState(loading2, {
      message: "SQLite busy",
      requestId: 2,
      type: "fail",
    });
    expect(failed2).toEqual({
      documentsByLocalId: ready1.documentsByLocalId,
      message: "SQLite busy",
      requestId: 2,
      status: "error",
    });

    const reset = transitionFavoritesDocumentLoadState(failed2, {
      type: "reset",
    });
    expect(reset).toBe(INITIAL_FAVORITES_DOCUMENT_LOAD_STATE);
  });
});
