import { afterEach, expect, test } from "bun:test";
import { World } from "./world";
import { createFoldersBatch, primary } from "./worldHelpers";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// The model takes a change for made once the device is idle, and a device that
// still has it queued is idle too.
test("a change that is still queued is not taken for made", async () => {
  const created = await World.create();
  world = created;
  const alice = await created.register("alice");
  const root = created.root(alice);
  const from = await created.createFolder(alice, root, "From");
  const to = await created.createFolder(alice, root, "To");
  const [first, second] = [
    await created.createDocument(alice, from, "first"),
    await created.createDocument(alice, from, "second"),
  ];
  await created.linkDocument(alice, second, to);

  primary(alice).setOnline(false);
  const changes = [
    ["create", () => created.createFolder(alice, root, "New")],
    ["create", () => createFoldersBatch(created, alice, root, ["A", "B"])],
    ["link", () => created.linkDocument(alice, first, to)],
    ["unlink", () => created.unlinkDocument(alice, second, to)],
    ["move", () => created.moveFolder(alice, from, to)],
  ] as const;
  for (const [write, change] of changes) {
    await expect(change()).rejects.toThrow(`${write} did not reach the API`);
  }
}, 120_000);
