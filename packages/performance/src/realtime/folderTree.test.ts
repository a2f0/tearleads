import { expect, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import {
  countSeededDocuments,
  parentPosition,
  seedFolderDocuments,
} from "./folderTree";

function fakeNoteSdk(failFolder?: string) {
  const createdNotes: { containerId: string; text: string }[] = [];
  const sdk = {
    containerContents: {
      documentLinks: () => ({
        openDocument: (input: { containerId: string; initialText: string }) => {
          createdNotes.push({
            containerId: input.containerId,
            text: input.initialText,
          });
          return {
            ensureInitialized: async () => input.containerId !== failFolder,
            requestRemoteSyncAndWait: async () => true,
          };
        },
      }),
    },
  } as unknown as Tearleads;
  return { createdNotes, sdk };
}

test("parentPosition lays out a breadth-first tree of fanout children", () => {
  expect(parentPosition(0, 10)).toBe(0);
  expect(parentPosition(9, 10)).toBe(0);
  expect(parentPosition(10, 10)).toBe(1);
  expect(parentPosition(25, 10)).toBe(2);
});

test("seedFolderDocuments batches every 25 notes and resumes incrementally", async () => {
  const { createdNotes, sdk } = fakeNoteSdk();
  const seededByFolder = new Map<string, number>();
  let settles = 0;
  const folders15 = Array.from({ length: 15 }, (_, i) => `folder-${i + 1}`);

  // 15 folders * 2 notes = 30 notes -> 2 batches (25 + 5), 2 settles.
  await seedFolderDocuments({
    created: folders15,
    documentsPerFolder: 2,
    sdk,
    seededByFolder,
    settle: async () => {
      settles += 1;
    },
  });
  expect(createdNotes).toHaveLength(30);
  expect(settles).toBe(2);
  expect(countSeededDocuments(seededByFolder)).toBe(30);

  // Growing to 17 folders seeds only the 2 new folders (4 notes -> 1 batch).
  const folders17 = [...folders15, "folder-16", "folder-17"];
  await seedFolderDocuments({
    created: folders17,
    documentsPerFolder: 2,
    sdk,
    seededByFolder,
    settle: async () => {
      settles += 1;
    },
  });
  expect(createdNotes).toHaveLength(34);
  expect(settles).toBe(3);
  expect(countSeededDocuments(seededByFolder)).toBe(34);

  // 0 documents per folder is a no-op.
  await seedFolderDocuments({
    created: folders17,
    documentsPerFolder: 0,
    sdk,
    seededByFolder,
    settle: async () => {
      settles += 1;
    },
  });
  expect(settles).toBe(3);
});

test("seedFolderDocuments propagates a failed note sync", async () => {
  const { sdk } = fakeNoteSdk("bad-folder");
  const seededByFolder = new Map<string, number>();
  await expect(
    seedFolderDocuments({
      created: ["good-folder", "bad-folder"],
      documentsPerFolder: 1,
      sdk,
      seededByFolder,
      settle: async () => undefined,
    }),
  ).rejects.toThrow("Note 1 in bad-folder did not sync.");
});
