import { afterEach, expect, test } from "bun:test";
import type { Device } from "./device";
import { openAsHeld, readText } from "./documentReads";
import { expectAccess } from "./expectations";
import { preparingAnswer } from "./preparingServer";
import { primary, type SharedDocument, World } from "./world";

let world: World | undefined;
afterEach(() => {
  world?.dispose();
  world = undefined;
});

async function sharedNote() {
  const created = await World.create();
  world = created;
  const alice = await created.register("alice");
  const bob = await created.register("bob");
  await created.addToOrganization(alice, bob);
  const folder = await created.createFolder(
    alice,
    created.root(alice),
    "plans",
  );
  const note = await created.createDocument(alice, folder, "seed\n");
  await created.shareWithUser(alice, folder, bob);
  await expectAccess(created, note);
  return { alice, bob, bobDevice: primary(bob), folder, note, world: created };
}

/** Answers the next `count` pulls of `note` as a server not ready for them. */
function answerPreparing(
  device: Device,
  { documentId }: SharedDocument,
  count: number,
): () => number {
  let answered = 0;
  device.transport.overrideResponses(
    ({ method, path }) =>
      method === "POST" && path === `/documents/${documentId}/sync`,
    () => {
      if (answered >= count) return null;
      answered += 1;
      return preparingAnswer(`test-${answered}`);
    },
  );
  return () => answered;
}

test("a refused edit excuses its own lines and nothing else", async () => {
  const { alice, bob, bobDevice, folder, note, world } = await sharedNote();
  await world.revoke(alice, folder, bob);
  await world.editDocument(bob, note, "seed\nbob\n");
  expect(await readText(bobDevice, world.documentRef(note))).toBe(
    "seed\nbob\n",
  );
  await expectAccess(world, note);

  // Bob's device must not show what the model never let Bob read.
  world.refusedEdits.forget(bobDevice, note.documentId);
  await expect(expectAccess(world, note)).rejects.toThrow("bob");
  world.refusedEdits.add(bobDevice, note.documentId, "seed\n", "seed\nbo\n");
  await expect(expectAccess(world, note)).rejects.toThrow("bob");
}, 60_000);

test("a user who may only read again sees newer text and the kept line", async () => {
  const { alice, bob, bobDevice, folder, note, world } = await sharedNote();
  await world.revoke(alice, folder, bob);
  await world.editDocument(bob, note, "seed\nbob\n");
  await world.editDocument(alice, note, "seed\nalice\n");
  const readers = await world.createGroup(alice, "readers");
  await world.addToGroup(alice, readers, bob);
  await world.shareWithGroup(alice, folder, readers, "read");
  await expectAccess(world, note);
  const text = await readText(bobDevice, world.documentRef(note));
  expect(text?.split("\n").sort()).toEqual(["", "alice", "bob", "seed"]);

  world.refusedEdits.forget(bobDevice, note.documentId);
  await expect(expectAccess(world, note)).rejects.toThrow("bob: shows");
}, 60_000);

test("a kept line does not excuse a reader who misses newer text", async () => {
  const { alice, bob, bobDevice, folder, note, world } = await sharedNote();
  await world.revoke(alice, folder, bob);
  await world.editDocument(bob, note, "seed\nbob\n");
  // Down before the edit, so that no pull can bring it to Bob.
  let failed = 0;
  let down = true;
  bobDevice.transport.overrideResponses(
    ({ method, path }) =>
      method === "POST" && path === `/documents/${note.documentId}/sync`,
    () => {
      if (!down) return null;
      failed += 1;
      return new Response(null, { status: 503 });
    },
  );
  await world.editDocument(alice, note, "seed\nalice\n");
  const readers = await world.createGroup(alice, "readers");
  await world.addToGroup(alice, readers, bob);
  await world.shareWithGroup(alice, folder, readers, "read");
  await expect(expectAccess(world, note)).rejects.toThrow(
    /bob: shows "seed\\nbob\\n" instead of "seed\\nalice\\n"/,
  );
  expect(failed).toBeGreaterThan(0);
  down = false;
  await expectAccess(world, note);
}, 60_000);

test("a reader comes back after joining a pull that was already on its way", async () => {
  const { alice, bobDevice, note, world } = await sharedNote();
  const store = await openAsHeld(bobDevice, note);
  const answered = answerPreparing(bobDevice, note, 1);
  const gate = bobDevice.transport.hold(
    "before-request",
    ({ method, path }) =>
      method === "POST" && path === `/documents/${note.documentId}/sync`,
  );
  // Held before the edit, so that no other pull can bring it first.
  await world.editDocument(alice, note, "seed\nalice\n");
  store.requestRemoteSync();
  await gate.wait();
  const access = expectAccess(world, note);
  // Time for the read to find this pull under way and wait for it.
  await Bun.sleep(500);
  expect(answered()).toBe(0);
  gate.release();
  await access;
  expect(answered()).toBe(1);
}, 60_000);

test("a reader comes back while the server prepares, but not for ever", async () => {
  const { alice, bobDevice, note, world } = await sharedNote();
  const ready = answerPreparing(bobDevice, note, 2);
  await world.editDocument(alice, note, "seed\nalice\n");
  await expectAccess(world, note);
  expect(ready()).toBe(2);

  const never = answerPreparing(bobDevice, note, Number.POSITIVE_INFINITY);
  await world.editDocument(alice, note, "seed\nalice\nagain\n");
  await expect(expectAccess(world, note)).rejects.toThrow(
    /bob: shows "seed\\nalice\\n" instead of "seed\\nalice\\nagain\\n"/,
  );
  expect(never()).toBeGreaterThan(2);
}, 90_000);

test("a device that is away may be behind, but shows nothing it never had", async () => {
  const { alice, bobDevice, folder, note, world } = await sharedNote();
  const isAway = (device: Device) => device === bobDevice;
  bobDevice.setOnline(false);
  await world.editDocument(alice, note, "newer\n");
  const unseen = await world.createDocument(alice, folder, "unseen\n");
  const sent = bobDevice.transport.history.length;
  const start = performance.now();
  await expectAccess(world, note, isAway);
  await expectAccess(world, unseen, isAway);
  // It is looked at as it is, and does not try to find the note it misses.
  expect(performance.now() - start).toBeLessThan(10_000);
  expect(bobDevice.transport.history).toHaveLength(sent);
  // Nobody else may be behind, and it may not either once it is back.
  await expect(
    expectAccess(world, note, (device) => device !== bobDevice),
  ).rejects.toThrow("bob");

  const store = await openAsHeld(bobDevice, {
    containerId: folder.id,
    documentId: note.documentId,
  });
  await store.setText("seed\nunknown\n");
  await expect(expectAccess(world, note, isAway)).rejects.toThrow("bob");
}, 60_000);
