import { describe, expect, test } from "bun:test";
import type { CompletedDownloadItem } from "@tearleads/client-sdk";
import {
  type DownloadHistoryStoreState,
  EMPTY_DOWNLOAD_HISTORY_SNAPSHOT,
  INITIAL_DOWNLOAD_HISTORY_STATE,
  transitionDownloadHistoryStore,
} from "./domainDownloadHistoryMachine";

function docItem(localId: string, title: string): CompletedDownloadItem {
  return {
    containerId: "folder-1",
    documentId: `remote-${localId}`,
    localId,
    objectKind: "document",
    title,
  };
}

function folderItem(localId: string, title: string): CompletedDownloadItem {
  return {
    documentId: `remote-${localId}`,
    localId,
    objectKind: "container",
    title,
  };
}

const DOC_ALPHA = docItem("alpha", "Alpha");
const FOLDER_TRIPS = folderItem("trips", "Trips");

const FILE_PHOTO: CompletedDownloadItem = {
  blobId: "blob-1",
  containerId: "folder-1",
  documentId: "remote-alpha",
  fileName: "photo.jpg",
  localId: "alpha",
  objectKind: "attachment",
  slotId: "photos:1",
  storageKey: "storage-1",
  title: "Alpha",
};

describe("transitionDownloadHistoryStore", () => {
  test("starts a load from idle, coalesces concurrent refreshes, and settles with follow-up", () => {
    const start = transitionDownloadHistoryStore(
      INITIAL_DOWNLOAD_HISTORY_STATE,
      { type: "refresh" },
    );
    expect(start).toEqual({
      effect: { requestId: 1, type: "load" },
      state: {
        requestId: 1,
        rerun: "none",
        snapshot: EMPTY_DOWNLOAD_HISTORY_SNAPSHOT,
        status: "loading",
      },
    });

    // Repeated refreshes mid-load coalesce into a single reload flag.
    const queued = transitionDownloadHistoryStore(start.state, {
      type: "refresh",
    });
    expect(queued.effect).toBeNull();
    expect(queued.state).toEqual({
      requestId: 1,
      rerun: "reload",
      snapshot: EMPTY_DOWNLOAD_HISTORY_SNAPSHOT,
      status: "loading",
    });
    const queuedAgain = transitionDownloadHistoryStore(queued.state, {
      type: "refresh",
    });
    expect(queuedAgain.state).toBe(queued.state);
    expect(queuedAgain.effect).toBeNull();

    // Settling the first load updates the snapshot and immediately triggers
    // the coalesced reload with a higher request id.
    const followUp = transitionDownloadHistoryStore(queued.state, {
      items: [DOC_ALPHA],
      requestId: 1,
      type: "load-succeeded",
    });
    expect(followUp.effect).toEqual({ requestId: 2, type: "load" });
    expect(followUp.state.status).toBe("loading");
    expect(followUp.state.snapshot.completed).toEqual([DOC_ALPHA]);

    // Stale completion for request 1 is ignored while request 2 is in flight.
    const stale = transitionDownloadHistoryStore(followUp.state, {
      items: [FOLDER_TRIPS],
      requestId: 1,
      type: "load-succeeded",
    });
    expect(stale.state).toBe(followUp.state);
    expect(stale.effect).toBeNull();

    const settled = transitionDownloadHistoryStore(followUp.state, {
      items: [FOLDER_TRIPS, DOC_ALPHA],
      requestId: 2,
      type: "load-succeeded",
    });
    expect(settled).toEqual({
      effect: null,
      state: {
        requestId: 2,
        snapshot: { completed: [FOLDER_TRIPS, DOC_ALPHA] },
        status: "idle",
      },
    });
  });

  test("preserves snapshot reference identity when loaded items are unchanged", () => {
    const loading = transitionDownloadHistoryStore(
      INITIAL_DOWNLOAD_HISTORY_STATE,
      { type: "refresh" },
    );
    const emptyReload = transitionDownloadHistoryStore(loading.state, {
      items: [],
      requestId: 1,
      type: "load-succeeded",
    });
    expect(emptyReload.state.snapshot).toBe(EMPTY_DOWNLOAD_HISTORY_SNAPSHOT);

    const loadingItems = transitionDownloadHistoryStore(emptyReload.state, {
      type: "refresh",
    });
    const loaded = transitionDownloadHistoryStore(loadingItems.state, {
      items: [DOC_ALPHA, FOLDER_TRIPS, FILE_PHOTO],
      requestId: 2,
      type: "load-succeeded",
    });
    const reloading = transitionDownloadHistoryStore(loaded.state, {
      type: "refresh",
    });
    const unchanged = transitionDownloadHistoryStore(reloading.state, {
      items: [{ ...DOC_ALPHA }, { ...FOLDER_TRIPS }, { ...FILE_PHOTO }],
      requestId: 3,
      type: "load-succeeded",
    });
    expect(unchanged.state.snapshot).toBe(loaded.state.snapshot);

    // Changing any field produces a new snapshot.
    const reloadingAgain = transitionDownloadHistoryStore(unchanged.state, {
      type: "refresh",
    });
    const changed = transitionDownloadHistoryStore(reloadingAgain.state, {
      items: [
        DOC_ALPHA,
        FOLDER_TRIPS,
        { ...FILE_PHOTO, blobId: "blob-updated" },
      ],
      requestId: 4,
      type: "load-succeeded",
    });
    expect(changed.state.snapshot).not.toBe(loaded.state.snapshot);
    expect(changed.state.snapshot.completed[2]).toEqual({
      ...FILE_PHOTO,
      blobId: "blob-updated",
    });
  });

  test("clear supersedes an in-flight load so a late load never resurrects cleared items", () => {
    const withItems: DownloadHistoryStoreState = {
      requestId: 1,
      snapshot: { completed: [DOC_ALPHA] },
      status: "idle",
    };
    const loading = transitionDownloadHistoryStore(withItems, {
      type: "refresh",
    });
    const clearing = transitionDownloadHistoryStore(loading.state, {
      type: "clear",
    });
    expect(clearing).toEqual({
      effect: { requestId: 3, type: "clear" },
      state: {
        requestId: 3,
        rerun: "none",
        snapshot: withItems.snapshot,
        status: "clearing",
      },
    });

    // Duplicate clear without an intervening refresh is a no-op.
    const dupClear = transitionDownloadHistoryStore(clearing.state, {
      type: "clear",
    });
    expect(dupClear.state).toBe(clearing.state);
    expect(dupClear.effect).toBeNull();

    // Late resolution of superseded load #2 is ignored.
    const lateLoad = transitionDownloadHistoryStore(clearing.state, {
      items: [FOLDER_TRIPS, DOC_ALPHA],
      requestId: 2,
      type: "load-succeeded",
    });
    expect(lateLoad.state).toBe(clearing.state);
    expect(lateLoad.effect).toBeNull();

    // A refresh arriving while clearing queues a post-clear reload.
    const refreshMidClear = transitionDownloadHistoryStore(clearing.state, {
      type: "refresh",
    });
    expect(refreshMidClear.state).toEqual({
      requestId: 3,
      rerun: "reload",
      snapshot: withItems.snapshot,
      status: "clearing",
    });

    // Settling clear empties the snapshot immediately and launches the reload.
    const cleared = transitionDownloadHistoryStore(refreshMidClear.state, {
      requestId: 3,
      type: "clear-succeeded",
    });
    expect(cleared).toEqual({
      effect: { requestId: 4, type: "load" },
      state: {
        requestId: 4,
        rerun: "none",
        snapshot: EMPTY_DOWNLOAD_HISTORY_SNAPSHOT,
        status: "loading",
      },
    });
  });

  test("a clear after a mid-clear refresh supersedes the pending reload, and clear-failed keeps snapshot", () => {
    const initial: DownloadHistoryStoreState = {
      requestId: 1,
      snapshot: { completed: [DOC_ALPHA] },
      status: "idle",
    };
    const clearing = transitionDownloadHistoryStore(initial, { type: "clear" });
    const midRefresh = transitionDownloadHistoryStore(clearing.state, {
      type: "refresh",
    });
    const secondClear = transitionDownloadHistoryStore(midRefresh.state, {
      type: "clear",
    });
    expect(secondClear).toEqual({
      effect: { requestId: 3, type: "clear" },
      state: {
        requestId: 3,
        rerun: "none",
        snapshot: initial.snapshot,
        status: "clearing",
      },
    });

    // Stale clear #2 settlement is ignored.
    const staleClear = transitionDownloadHistoryStore(secondClear.state, {
      requestId: 2,
      type: "clear-succeeded",
    });
    expect(staleClear.state).toBe(secondClear.state);

    // Failed clear preserves the snapshot rather than claiming success.
    const failedClear = transitionDownloadHistoryStore(secondClear.state, {
      requestId: 3,
      type: "clear-failed",
    });
    expect(failedClear).toEqual({
      effect: null,
      state: {
        requestId: 3,
        snapshot: initial.snapshot,
        status: "idle",
      },
    });
  });

  test("unwatched drops queued reruns and mismatched events in every state are ignored", () => {
    expect(
      transitionDownloadHistoryStore(INITIAL_DOWNLOAD_HISTORY_STATE, {
        type: "unwatched",
      }).state,
    ).toBe(INITIAL_DOWNLOAD_HISTORY_STATE);
    expect(
      transitionDownloadHistoryStore(INITIAL_DOWNLOAD_HISTORY_STATE, {
        items: [DOC_ALPHA],
        requestId: 0,
        type: "load-succeeded",
      }).state,
    ).toBe(INITIAL_DOWNLOAD_HISTORY_STATE);
    expect(
      transitionDownloadHistoryStore(INITIAL_DOWNLOAD_HISTORY_STATE, {
        requestId: 0,
        type: "load-failed",
      }).state,
    ).toBe(INITIAL_DOWNLOAD_HISTORY_STATE);
    expect(
      transitionDownloadHistoryStore(INITIAL_DOWNLOAD_HISTORY_STATE, {
        requestId: 0,
        type: "clear-succeeded",
      }).state,
    ).toBe(INITIAL_DOWNLOAD_HISTORY_STATE);
    expect(
      transitionDownloadHistoryStore(INITIAL_DOWNLOAD_HISTORY_STATE, {
        requestId: 0,
        type: "clear-failed",
      }).state,
    ).toBe(INITIAL_DOWNLOAD_HISTORY_STATE);

    const loadingWithRerun = transitionDownloadHistoryStore(
      transitionDownloadHistoryStore(INITIAL_DOWNLOAD_HISTORY_STATE, {
        type: "refresh",
      }).state,
      { type: "refresh" },
    ).state;
    const unwatched = transitionDownloadHistoryStore(loadingWithRerun, {
      type: "unwatched",
    });
    expect(unwatched.state).toEqual({
      requestId: 1,
      rerun: "none",
      snapshot: EMPTY_DOWNLOAD_HISTORY_SNAPSHOT,
      status: "loading",
    });

    // Failed load after unwatched settles cleanly to idle with no follow-up.
    const failedAfterUnwatch = transitionDownloadHistoryStore(unwatched.state, {
      requestId: 1,
      type: "load-failed",
    });
    expect(failedAfterUnwatch).toEqual({
      effect: null,
      state: {
        requestId: 1,
        snapshot: EMPTY_DOWNLOAD_HISTORY_SNAPSHOT,
        status: "idle",
      },
    });
  });
});
