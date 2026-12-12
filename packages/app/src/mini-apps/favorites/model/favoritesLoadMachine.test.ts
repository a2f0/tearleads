import { describe, expect, test } from "bun:test";
import { syncedContainerDocumentObjectSyncState } from "@tearleads/client-sdk";
import type { FavoriteDocumentRow } from "./favoritesItemModel";
import {
  INITIAL_FAVORITES_DOCUMENT_LOAD_STATE,
  transitionFavoritesDocumentLoadState,
} from "./favoritesLoadMachine";

const docRow: FavoriteDocumentRow = {
  avatar: null,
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
  test("tracks initial load, stale-while-revalidate refresh, error recovery, and scope restart", () => {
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

    const failed2 = transitionFavoritesDocumentLoadState(loading2, {
      message: "SQLite busy",
      requestId: 2,
      type: "fail",
    });
    expect(failed2).toEqual({
      documentsByLocalId: ready1.documentsByLocalId,
      hasSettled: true,
      message: "SQLite busy",
      requestId: 2,
      status: "error",
    });

    // Retry via start from a post-ready error retains previous rows and settled flag.
    const retry3 = transitionFavoritesDocumentLoadState(failed2, {
      requestId: 3,
      type: "start",
    });
    expect(retry3).toEqual({
      documentsByLocalId: ready1.documentsByLocalId,
      hasSettled: true,
      requestId: 3,
      status: "loading",
    });

    // Failed initial load preserves hasSettled: false across retry so UI shows Loading.
    const initialFail = transitionFavoritesDocumentLoadState(loading1, {
      message: "Initial failure",
      requestId: 1,
      type: "fail",
    });
    expect(initialFail).toEqual({
      documentsByLocalId:
        INITIAL_FAVORITES_DOCUMENT_LOAD_STATE.documentsByLocalId,
      hasSettled: false,
      message: "Initial failure",
      requestId: 1,
      status: "error",
    });
    const initialRetry = transitionFavoritesDocumentLoadState(initialFail, {
      requestId: 5,
      type: "start",
    });
    expect(initialRetry).toEqual({
      documentsByLocalId:
        INITIAL_FAVORITES_DOCUMENT_LOAD_STATE.documentsByLocalId,
      hasSettled: false,
      requestId: 5,
      status: "loading",
    });

    // Scope switch via restart drops previous rows and clears hasSettled.
    const restarted4 = transitionFavoritesDocumentLoadState(ready1, {
      requestId: 4,
      type: "restart",
    });
    expect(restarted4.status).toBe("loading");
    if (restarted4.status === "loading") {
      expect(restarted4.hasSettled).toBe(false);
      expect(restarted4.documentsByLocalId.size).toBe(0);
    }
  });

  test("ignores resolve/fail outside loading and stale request ids across reset", () => {
    expect(
      transitionFavoritesDocumentLoadState(
        INITIAL_FAVORITES_DOCUMENT_LOAD_STATE,
        { documentsByLocalId: new Map(), requestId: 1, type: "resolve" },
      ),
    ).toBe(INITIAL_FAVORITES_DOCUMENT_LOAD_STATE);

    expect(
      transitionFavoritesDocumentLoadState(
        INITIAL_FAVORITES_DOCUMENT_LOAD_STATE,
        { message: "err", requestId: 1, type: "fail" },
      ),
    ).toBe(INITIAL_FAVORITES_DOCUMENT_LOAD_STATE);

    const started1 = transitionFavoritesDocumentLoadState(
      INITIAL_FAVORITES_DOCUMENT_LOAD_STATE,
      { requestId: 1, type: "start" },
    );
    const reset = transitionFavoritesDocumentLoadState(started1, {
      type: "reset",
    });
    expect(reset).toBe(INITIAL_FAVORITES_DOCUMENT_LOAD_STATE);

    const started2 = transitionFavoritesDocumentLoadState(reset, {
      requestId: 2,
      type: "start",
    });
    expect(
      transitionFavoritesDocumentLoadState(started2, {
        documentsByLocalId: new Map([[docRow.localId, docRow]]),
        requestId: 1,
        type: "resolve",
      }),
    ).toBe(started2);
    expect(
      transitionFavoritesDocumentLoadState(started2, {
        message: "stale failure",
        requestId: 1,
        type: "fail",
      }),
    ).toBe(started2);

    const ready2 = transitionFavoritesDocumentLoadState(started2, {
      documentsByLocalId: new Map([[docRow.localId, docRow]]),
      requestId: 2,
      type: "resolve",
    });
    expect(
      transitionFavoritesDocumentLoadState(ready2, {
        documentsByLocalId: new Map(),
        requestId: 2,
        type: "resolve",
      }),
    ).toBe(ready2);
    expect(
      transitionFavoritesDocumentLoadState(ready2, {
        message: "late fail",
        requestId: 2,
        type: "fail",
      }),
    ).toBe(ready2);
  });
});
