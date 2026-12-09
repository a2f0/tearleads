import { expect, test } from "bun:test";
import type { BlobStore } from "@tearleads/client-sdk";
import {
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
