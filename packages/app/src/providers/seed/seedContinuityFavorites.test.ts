import { beforeEach, describe, expect, test } from "bun:test";
import type { SeedSpec } from "@tearleads/app-domain/document-types/continuity/continuityAssets";
import {
  clearLocalFavoritesForScope,
  getFavoritesStorageKey,
  getSeededFavoritesMarkerKey,
  loadLocalFavorites,
  saveLocalFavorites,
} from "../../stores/favorites/localFavoritesStorage";
import {
  collectContinuityFavoriteTargets,
  seedLocalContinuityFavorites,
} from "./seedContinuityFavorites";

const SIGNING_FP = "a".repeat(64);
const SIGNING_KEY = new Uint8Array(64).fill(7);
const ROOT_ID = "00000000-0000-4000-8000-000000000001";
const DATASET_SHA = "b".repeat(64);

const SPEC: SeedSpec = {
  files: [
    {
      attachments: [],
      favorite: true,
      fields: { title: "Fav passcode" },
      id: "fav-pass",
      kind: "passcode",
    },
    {
      attachments: [],
      fields: { title: "Plain passcode" },
      kind: "passcode",
    },
  ],
  folders: [
    {
      favorite: true,
      files: [
        {
          attachments: [],
          favorite: true,
          fields: { listName: "Checklist" },
          kind: "todo_list",
        },
      ],
      folders: [
        {
          favorite: true,
          name: "Nested",
          notes: [{ favorite: true, text: "Nested fav note" }],
        },
      ],
      name: "Family",
      notes: [{ text: "Not fav" }],
    },
  ],
  identitySeedPhrase: "test phrase",
  notes: [{ favorite: true, text: "Root fav note" }],
  schemaVersion: 10,
};

describe("seedContinuityFavorites", () => {
  beforeEach(() => {
    clearLocalFavoritesForScope(SIGNING_FP);
  });

  test("collects favorite root docs, folders, and nested folder items deterministically", async () => {
    const targets = await collectContinuityFavoriteTargets({
      datasetSha256: DATASET_SHA,
      rootId: ROOT_ID,
      signingPrivateKey: SIGNING_KEY,
      spec: SPEC,
    });
    expect(targets.map((t) => t.kind)).toEqual([
      "document",
      "document",
      "container",
      "document",
      "container",
      "document",
    ]);
    const repeat = await collectContinuityFavoriteTargets({
      datasetSha256: DATASET_SHA,
      rootId: ROOT_ID,
      signingPrivateKey: SIGNING_KEY,
      spec: SPEC,
    });
    expect(repeat).toEqual(targets);
  });

  test("matches Rust seed_local_id and seed_folder_id golden vectors bit-for-bit", async () => {
    const goldenKey = Uint8Array.from({ length: 32 }, (_, idx) => idx + 1);
    const targets = await collectContinuityFavoriteTargets({
      datasetSha256: "sha-abc",
      rootId: "root-1",
      signingPrivateKey: goldenKey,
      spec: {
        files: [],
        folders: [{ favorite: true, name: "Family", notes: [] }],
        identitySeedPhrase: "test phrase",
        notes: [{ favorite: true, text: "Golden note" }],
        schemaVersion: 10,
      },
    });
    expect(targets).toEqual([
      {
        kind: "document",
        localId:
          "619c59f26d6858e31c4d98bc57604e8093b1ad92c6e13fb66bd0f2c178f02085",
      },
      {
        containerId: "855088de-9962-4f31-a472-354cc7c2c88e",
        kind: "container",
      },
    ]);
  });

  test("merges into local favorites idempotently without clobbering existing user pins", async () => {
    const storageKey = getFavoritesStorageKey(SIGNING_FP);
    saveLocalFavorites(storageKey, [
      {
        addedAt: "2026-01-01T00:00:00.000Z",
        id: "user-custom-doc",
        kind: "document",
      },
    ]);

    const runSeed = (nowIso: string) =>
      seedLocalContinuityFavorites({
        datasetSha256: DATASET_SHA,
        nowIso,
        rootId: ROOT_ID,
        signingFingerprint: SIGNING_FP,
        signingPrivateKey: SIGNING_KEY,
        spec: SPEC,
      });
    expect(await runSeed("2026-10-01T00:00:00.000Z")).toBe(6);
    expect(await runSeed("2026-10-02T00:00:00.000Z")).toBe(0);

    const stored = loadLocalFavorites(storageKey);
    expect(stored).toHaveLength(7);
    expect(stored[0]?.id).toBe("user-custom-doc");

    // Unpinning a seeded favorite must stay unpinned on subsequent reseeds.
    saveLocalFavorites(
      storageKey,
      stored.filter((_, index) => index !== 1),
    );
    expect(await runSeed("2026-10-03T00:00:00.000Z")).toBe(0);
    expect(loadLocalFavorites(storageKey)).toHaveLength(6);

    // Clearing the scope (logout / key destruction) removes the seeded marker
    // so reseeding the same dataset restores favorites cleanly.
    clearLocalFavoritesForScope(SIGNING_FP);
    expect(
      localStorage.getItem(getSeededFavoritesMarkerKey(SIGNING_FP)),
    ).toBeNull();
    expect(await runSeed("2026-10-04T00:00:00.000Z")).toBe(6);
    expect(loadLocalFavorites(storageKey)).toHaveLength(6);

    // Seeding root B, then re-seeding root A after removing a root-A favorite,
    // must keep root A's removed favorite unpinned.
    const rootAFavs = loadLocalFavorites(storageKey);
    saveLocalFavorites(storageKey, rootAFavs.slice(1));
    expect(
      await seedLocalContinuityFavorites({
        datasetSha256: DATASET_SHA,
        nowIso: "2026-10-05T00:00:00.000Z",
        rootId: "00000000-0000-4000-8000-000000000099",
        signingFingerprint: SIGNING_FP,
        signingPrivateKey: SIGNING_KEY,
        spec: SPEC,
      }),
    ).toBe(6);
    expect(await runSeed("2026-10-06T00:00:00.000Z")).toBe(0);
    expect(loadLocalFavorites(storageKey)).toHaveLength(11);
  });

  test("does not persist favorites or marker when aborted mid-derivation", async () => {
    const controller = new AbortController();
    const originalSign = crypto.subtle.sign.bind(crypto.subtle);
    let signCalls = 0;
    crypto.subtle.sign = (async (...args: Parameters<SubtleCrypto["sign"]>) => {
      signCalls += 1;
      if (signCalls === 2) {
        controller.abort();
      }
      return await originalSign(...args);
    }) as SubtleCrypto["sign"];

    try {
      await expect(
        seedLocalContinuityFavorites({
          datasetSha256: DATASET_SHA,
          nowIso: "2026-10-07T00:00:00.000Z",
          rootId: ROOT_ID,
          signal: controller.signal,
          signingFingerprint: SIGNING_FP,
          signingPrivateKey: SIGNING_KEY,
          spec: SPEC,
        }),
      ).rejects.toThrow();
    } finally {
      crypto.subtle.sign = originalSign;
    }

    expect(signCalls).toBeGreaterThanOrEqual(2);
    expect(loadLocalFavorites(getFavoritesStorageKey(SIGNING_FP))).toEqual([]);
    expect(
      localStorage.getItem(getSeededFavoritesMarkerKey(SIGNING_FP)),
    ).toBeNull();
  });
});
