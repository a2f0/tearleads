import { expect, test } from "bun:test";
import {
  METADATA_SYNC_CONCURRENCY,
  syncFoldersTogether,
} from "./metadataSyncPool";

const FOLDERS = Array.from(
  { length: METADATA_SYNC_CONCURRENCY + 2 },
  (_, index) => `f-${index}`,
);

/** Syncs that stay in flight until the test settles them. */
function gate() {
  const started: string[] = [];
  const settle = new Map<string, (error?: Error) => void>();
  return {
    started,
    release: (folder: string, error?: Error) => settle.get(folder)?.(error),
    sync: (folder: string) => {
      started.push(folder);
      return new Promise<void>((resolve, reject) => {
        settle.set(folder, (error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

function turn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test("a pass that is no longer current starts no more syncs and waits for those in flight", async () => {
  const { started, release, sync } = gate();
  let current = true;
  let settled = false;
  const done = syncFoldersTogether({
    folders: FOLDERS,
    isCurrent: () => current,
    onLaterFailure: () => undefined,
    sync,
  }).then(() => {
    settled = true;
  });
  await turn();
  expect(started).toEqual(FOLDERS.slice(0, METADATA_SYNC_CONCURRENCY));

  current = false;
  release("f-0");
  await turn();
  // Its place is not handed on, and the pass still waits for the remaining workers.
  expect(started).toHaveLength(METADATA_SYNC_CONCURRENCY);
  expect(settled).toBe(false);

  for (const folder of FOLDERS.slice(1, METADATA_SYNC_CONCURRENCY)) {
    release(folder);
  }
  await done;
  expect(started).toHaveLength(METADATA_SYNC_CONCURRENCY);
});

test("the first failure is thrown and a later one is reported, not dropped", async () => {
  const { started, release, sync } = gate();
  const later: unknown[] = [];
  let heldSlots = 0;
  const done = syncFoldersTogether({
    folders: FOLDERS,
    holdBatchSlot: () => {
      heldSlots += 1;
      return () => {
        heldSlots -= 1;
      };
    },
    isCurrent: () => true,
    onLaterFailure: (error) => later.push(error),
    sync,
  });
  await turn();
  expect(heldSlots).toBe(METADATA_SYNC_CONCURRENCY);
  release("f-1", new Error("first"));
  await turn();
  release("f-3", new Error("second"));
  for (const folder of FOLDERS.slice(0, METADATA_SYNC_CONCURRENCY)) {
    if (folder !== "f-1" && folder !== "f-3") release(folder);
  }
  await expect(done).rejects.toThrow("first");
  expect(later).toEqual([new Error("second")]);
  expect(started).toHaveLength(METADATA_SYNC_CONCURRENCY);
  expect(heldSlots).toBe(0);
});

test("fewer folders than workers all sync, and none is an empty pass", async () => {
  const synced: string[] = [];
  const input = {
    isCurrent: () => true,
    onLaterFailure: () => undefined,
    sync: async (folder: string) => {
      synced.push(folder);
    },
  };
  await syncFoldersTogether({ ...input, folders: ["a", "b"] });
  await syncFoldersTogether({ ...input, folders: [] });
  expect(synced).toEqual(["a", "b"]);
});
