import { beforeEach, describe, expect, test } from "bun:test";
import type { SeedSpec } from "@tearleads/app-domain/document-types/continuity/continuityAssets";
import {
  clearLocalFavoritesForScope,
  getFavoritesStorageKey,
  loadLocalFavorites,
  saveLocalFavorites,
} from "../../stores/favorites/localFavoritesStorage";
import {
  collectContinuityFavoriteTargets,
  getSeededFavoritesMarkerKey,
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
  schemaVersion: 9,
};

describe("seedContinuityFavorites", () => {
  beforeEach(() => {
    clearLocalFavoritesForScope(SIGNING_FP);
    localStorage.removeItem(getSeededFavoritesMarkerKey(SIGNING_FP));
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
  });
});
