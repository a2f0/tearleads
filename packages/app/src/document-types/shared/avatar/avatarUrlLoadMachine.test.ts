import { expect, test } from "bun:test";
import type { BlobStore } from "@tearleads/client-sdk";
import {
  type AvatarUrlLoadState,
  INITIAL_AVATAR_URL_LOAD_STATE,
  transitionAvatarUrlLoad,
} from "./avatarUrlLoadMachine";

const STORE_A = {} as BlobStore;
const STORE_B = {} as BlobStore;

test("avatarUrlLoadMachine keeps loading and published slots across unchanged sync refreshes", () => {
  const req1 = {};
  const t1 = transitionAvatarUrlLoad(INITIAL_AVATAR_URL_LOAD_STATE, {
    blobStore: STORE_A,
    request: req1,
    targets: new Map([
      ["c1", "k1"],
      ["c2", "k2"],
    ]),
    type: "sync",
  });
  expect(t1.toLoad.map((item) => item.id)).toEqual(["c1", "c2"]);
  expect(t1.toRevoke).toEqual([]);

  const t2 = transitionAvatarUrlLoad(t1.state, {
    blobStore: STORE_A,
    id: "c1",
    request: req1,
    storageKey: "k1",
    type: "resolved",
    url: "blob:u1",
  });
  expect(t2.state.urls).toEqual({ c1: "blob:u1" });

  // Sync refresh with unchanged targets keeps c1 published and c2 in flight.
  const req2 = {};
  const t3 = transitionAvatarUrlLoad(t2.state, {
    blobStore: STORE_A,
    request: req2,
    targets: new Map([
      ["c1", "k1"],
      ["c2", "k2"],
    ]),
    type: "sync",
  });
  expect(t3.state).toBe(t2.state);
  expect(t3.toLoad).toEqual([]);
  expect(t3.toRevoke).toEqual([]);

  // c2 finishes under req1 and publishes cleanly.
  const t4 = transitionAvatarUrlLoad(t3.state, {
    blobStore: STORE_A,
    id: "c2",
    request: req1,
    storageKey: "k2",
    type: "resolved",
    url: "blob:u2",
  });
  expect(t4.state.urls).toEqual({ c1: "blob:u1", c2: "blob:u2" });
});

test("avatarUrlLoadMachine isolates store switches and clears failed loads for retry", () => {
  const reqA = {};
  const t1 = transitionAvatarUrlLoad(INITIAL_AVATAR_URL_LOAD_STATE, {
    blobStore: STORE_A,
    request: reqA,
    targets: new Map([["c1", "k1"]]),
    type: "sync",
  });

  // Switch store before reqA resolves: STORE_B starts its own load.
  const reqB = {};
  const t2 = transitionAvatarUrlLoad(t1.state, {
    blobStore: STORE_B,
    request: reqB,
    targets: new Map([["c1", "k1"]]),
    type: "sync",
  });
  expect(t2.toLoad).toEqual([{ id: "c1", request: reqB, storageKey: "k1" }]);

  // Late failure or success from STORE_A must not clear STORE_B's loading slot.
  const t3 = transitionAvatarUrlLoad(t2.state, {
    blobStore: STORE_A,
    id: "c1",
    request: reqA,
    storageKey: "k1",
    type: "resolved",
    url: null,
  });
  expect(t3.state).toBe(t2.state);
  expect(t3.state.slots.get("c1")?.status).toBe("loading");

  const t4 = transitionAvatarUrlLoad(t3.state, {
    blobStore: STORE_A,
    id: "c1",
    request: reqA,
    storageKey: "k1",
    type: "resolved",
    url: "blob:stale-a",
  });
  expect(t4.state).toBe(t2.state);
  expect(t4.toRevoke).toEqual(["blob:stale-a"]);

  // Current store failure clears the slot so the next sync retries.
  const t5 = transitionAvatarUrlLoad(t4.state, {
    blobStore: STORE_B,
    id: "c1",
    request: reqB,
    storageKey: "k1",
    type: "resolved",
    url: null,
  });
  expect(t5.state.slots.has("c1")).toBe(false);

  const reqRetry = {};
  const t6 = transitionAvatarUrlLoad(t5.state, {
    blobStore: STORE_B,
    request: reqRetry,
    targets: new Map([["c1", "k1"]]),
    type: "sync",
  });
  expect(t6.toLoad).toEqual([
    { id: "c1", request: reqRetry, storageKey: "k1" },
  ]);

  const t7 = transitionAvatarUrlLoad(t6.state, {
    blobStore: STORE_B,
    id: "c1",
    request: reqRetry,
    storageKey: "k1",
    type: "resolved",
    url: "blob:fresh-b",
  });
  const unmounted = transitionAvatarUrlLoad(t7.state, { type: "unmount" });
  expect(unmounted.toRevoke).toEqual(["blob:fresh-b"]);
  expect(unmounted.state).toBe(INITIAL_AVATAR_URL_LOAD_STATE);
});

// Two avatars listed: c1 shown, c2 (an image too large to preview, so its
// read gave nothing) with no slot.
function shownAndMissing() {
  const request = {};
  const synced = transitionAvatarUrlLoad(INITIAL_AVATAR_URL_LOAD_STATE, {
    blobStore: STORE_A,
    request,
    targets: new Map([
      ["c1", "k1"],
      ["c2", "k2"],
    ]),
    type: "sync",
  });
  const shown = transitionAvatarUrlLoad(synced.state, {
    blobStore: STORE_A,
    id: "c1",
    request,
    storageKey: "k1",
    type: "resolved",
    url: "blob:original",
  });
  return transitionAvatarUrlLoad(shown.state, {
    blobStore: STORE_A,
    id: "c2",
    request,
    storageKey: "k2",
    type: "resolved",
    url: null,
  }).state;
}

test("a drawn thumbnail reloads a shown avatar without dropping its URL", () => {
  const state = shownAndMissing();
  const reload = {};
  const changed = transitionAvatarUrlLoad(state, {
    request: reload,
    storageKey: "k1",
    type: "thumbnailChanged",
  });
  expect(changed.toLoad).toEqual([
    { id: "c1", request: reload, storageKey: "k1" },
  ]);
  expect(changed.state.urls).toBe(state.urls);

  const replaced = transitionAvatarUrlLoad(changed.state, {
    blobStore: STORE_A,
    id: "c1",
    request: reload,
    storageKey: "k1",
    type: "resolved",
    url: "blob:thumbnail",
  });
  expect(replaced.state.urls).toEqual({ c1: "blob:thumbnail" });
  expect(replaced.toRevoke).toEqual(["blob:original"]);

  // A reload that finds nothing keeps what is shown.
  const again = {};
  const failed = transitionAvatarUrlLoad(
    transitionAvatarUrlLoad(replaced.state, {
      request: again,
      storageKey: "k1",
      type: "thumbnailChanged",
    }).state,
    {
      blobStore: STORE_A,
      id: "c1",
      request: again,
      storageKey: "k1",
      type: "resolved",
      url: null,
    },
  );
  expect(failed.state.urls).toEqual({ c1: "blob:thumbnail" });
  expect(failed.toRevoke).toEqual([]);
});

test("a drawn thumbnail loads an avatar that had nothing to show", () => {
  const reload = {};
  const changed = transitionAvatarUrlLoad(shownAndMissing(), {
    request: reload,
    storageKey: "k2",
    type: "thumbnailChanged",
  });
  expect(changed.toLoad).toEqual([
    { id: "c2", request: reload, storageKey: "k2" },
  ]);
  const shown = transitionAvatarUrlLoad(changed.state, {
    blobStore: STORE_A,
    id: "c2",
    request: reload,
    storageKey: "k2",
    type: "resolved",
    url: "blob:large-thumbnail",
  });
  expect(shown.state.urls).toEqual({
    c1: "blob:original",
    c2: "blob:large-thumbnail",
  });
});

test("a database change reloads every avatar; another blob's change none", () => {
  const state = shownAndMissing();
  const unrelated = transitionAvatarUrlLoad(state, {
    request: {},
    storageKey: "k9",
    type: "thumbnailChanged",
  });
  expect(unrelated.state).toBe(state);
  expect(unrelated.toLoad).toEqual([]);

  const all = transitionAvatarUrlLoad(state, {
    request: {},
    storageKey: null,
    type: "thumbnailChanged",
  });
  expect(all.toLoad.map((item) => item.id)).toEqual(["c1", "c2"]);
});

test("an avatar awaiting a thumbnail stays settled across sync refreshes until thumbnailChanged", () => {
  const req1 = {};
  const synced = transitionAvatarUrlLoad(INITIAL_AVATAR_URL_LOAD_STATE, {
    blobStore: STORE_A,
    request: req1,
    targets: new Map([["large", "k-large"]]),
    type: "sync",
  });
  const settled = transitionAvatarUrlLoad(synced.state, {
    awaitingThumbnail: true,
    blobStore: STORE_A,
    id: "large",
    request: req1,
    storageKey: "k-large",
    type: "resolved",
    url: null,
  });
  expect(settled.state.slots.get("large")).toEqual({
    status: "awaiting-thumbnail",
    storageKey: "k-large",
  });

  // Repeated syncs with the same storage key do not re-read.
  const resynced = transitionAvatarUrlLoad(settled.state, {
    blobStore: STORE_A,
    request: {},
    targets: new Map([["large", "k-large"]]),
    type: "sync",
  });
  expect(resynced.state).toBe(settled.state);
  expect(resynced.toLoad).toEqual([]);

  // Drawing the thumbnail transitions the slot back to loading and publishes it.
  const thumbReq = {};
  const changed = transitionAvatarUrlLoad(resynced.state, {
    request: thumbReq,
    storageKey: "k-large",
    type: "thumbnailChanged",
  });
  expect(changed.toLoad).toEqual([
    { id: "large", request: thumbReq, storageKey: "k-large" },
  ]);
  const published = transitionAvatarUrlLoad(changed.state, {
    blobStore: STORE_A,
    id: "large",
    request: thumbReq,
    storageKey: "k-large",
    type: "resolved",
    url: "blob:thumb",
  });
  expect(published.state.urls).toEqual({ large: "blob:thumb" });
});

test("only the latest reload may replace a shown avatar", () => {
  const first = {};
  const second = {};
  const reloading = [first, second].reduce<AvatarUrlLoadState>(
    (state, request) =>
      transitionAvatarUrlLoad(state, {
        request,
        storageKey: "k1",
        type: "thumbnailChanged",
      }).state,
    shownAndMissing(),
  );
  const stale = transitionAvatarUrlLoad(reloading, {
    blobStore: STORE_A,
    id: "c1",
    request: first,
    storageKey: "k1",
    type: "resolved",
    url: "blob:stale",
  });
  expect(stale.state).toBe(reloading);
  expect(stale.toRevoke).toEqual(["blob:stale"]);
});
