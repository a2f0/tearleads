import { expect, test } from "bun:test";
import { syncFoldersTogether } from "./metadataSyncPool";

const FOLDERS = ["a", "b", "c", "d", "e", "f"];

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
  expect(started).toEqual(["a", "b", "c", "d"]);

  current = false;
  release("a");
  await turn();
  // Its place is not handed on, and the pass still waits for the other three.
  expect(started).toHaveLength(4);
  expect(settled).toBe(false);

  for (const folder of ["b", "c", "d"]) release(folder);
  await done;
  expect(started).toHaveLength(4);
});

test("the first failure is thrown and a later one is reported, not dropped", async () => {
  const { started, release, sync } = gate();
  const later: unknown[] = [];
  const done = syncFoldersTogether({
    folders: FOLDERS,
    isCurrent: () => true,
    onLaterFailure: (error) => later.push(error),
    sync,
  });
  await turn();
  release("b", new Error("first"));
  await turn();
  release("d", new Error("second"));
  release("a");
  release("c");
  await expect(done).rejects.toThrow("first");
  expect(later).toEqual([new Error("second")]);
  expect(started).toHaveLength(4);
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
