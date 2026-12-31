import { afterEach, expect, test } from "bun:test";
import { expectAccess } from "../harness/expectations";
import { type User, World } from "../harness/world";
import {
  firstDevice,
  folderWithBobsKey,
  memberOf,
  writesOf,
} from "./purge/deletedFolder.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const NEW_KEY = "new folder key 200";

/** Carol and the group she is in, which has no folder yet. */
async function groupOfCarol(world: World, alice: User) {
  const carol = await memberOf(world, alice, "carol");
  const office = await world.createGroup(alice, "Office");
  await world.addToGroup(alice, office, carol);
  return office;
}

test("a hidden folder gets a new key before another group can open it", async () => {
  world = await World.create();
  const { alice, document, folder, keyEpoch } = await folderWithBobsKey(world);
  const office = await groupOfCarol(world, alice);
  const laptop = firstDevice(alice);

  const current = world;
  const first = await writesOf(laptop, () =>
    current.shareWithGroup(alice, folder, office, "read"),
  );
  expect(first).toEqual([NEW_KEY]);
  expect(await world.keyEpoch(alice, folder)).toBe(keyEpoch + 1);
  await world.editDocument(alice, document, "after Bob left");
  await expectAccess(world, document);
}, 300_000);

test("a group gets another access level in a hidden folder", async () => {
  world = await World.create();
  const { alice, document, folder, keyEpoch, team } =
    await folderWithBobsKey(world);
  const carol = await memberOf(world, alice, "carol");
  const current = world;
  const first = await writesOf(firstDevice(alice), () =>
    current.shareWithGroup(alice, folder, team, "read"),
  );
  expect(first).toEqual([NEW_KEY]);
  expect(await world.keyEpoch(alice, folder)).toBe(keyEpoch + 1);
  // Alice is not in the group herself, so it gets a new key with Carol, and every
  // folder of the group with it, hidden before or not.
  await world.addToGroup(alice, team, carol);
  expect(await world.keyEpoch(alice, folder)).toBe(keyEpoch + 2);
  await world.editDocument(alice, document, "after Bob left");
  await expectAccess(world, document);
}, 300_000);

test("a hidden folder keeps its new key if the server refuses the share", async () => {
  world = await World.create();
  const { alice, document, folder, keyEpoch } = await folderWithBobsKey(world);
  const office = await groupOfCarol(world, alice);
  const laptop = firstDevice(alice);

  const current = world;
  const share = () => current.shareWithGroup(alice, folder, office, "read");
  let refusals = 1;
  laptop.transport.overrideResponses(
    ({ path }) => path.endsWith("/policy-commit"),
    () => {
      refusals -= 1;
      return refusals < 0
        ? null
        : Response.json({ code: "forbidden", error: "no" }, { status: 403 });
    },
  );
  const first = await writesOf(laptop, async () => {
    await expect(share()).rejects.toThrow();
  });
  expect(first).toEqual([NEW_KEY]);
  expect(await writesOf(laptop, share)).toEqual([]);
  expect(await world.keyEpoch(alice, folder)).toBe(keyEpoch + 1);
  await expectAccess(world, document);
}, 300_000);

test("two devices share a hidden folder at once", async () => {
  world = await World.create();
  const { alice, document, folder, keyEpoch } = await folderWithBobsKey(world);
  const office = await groupOfCarol(world, alice);
  const dave = await memberOf(world, alice, "dave");
  const studio = await world.createGroup(alice, "Studio");
  await world.addToGroup(alice, studio, dave);
  const phone = await world.newDevice(alice);
  const current = world;
  const shares = [
    () => current.shareWithGroup(alice, folder, office, "read"),
    () => current.shareWithGroup(alice, folder, studio, "read", phone),
  ];

  // Both have read the folder with its old key before either sends the new one.
  const gates = [firstDevice(alice), phone].map(({ transport }) =>
    transport.hold("before-request", ({ path }) => path.endsWith("/rekey")),
  );
  const both = Promise.allSettled(shares.map((share) => share()));
  await Promise.all(gates.map((gate) => gate.wait()));
  for (const gate of gates) gate.release();
  const results = await both;
  // Whoever was too late tries again, as the user would.
  for (const [index, { status }] of results.entries()) {
    if (status === "rejected") await shares[index]?.();
  }
  expect(await world.keyEpoch(alice, folder)).toBe(keyEpoch + 1);
  await expectAccess(world, document);
}, 300_000);

test("a hidden folder gets a new key after the app was restarted", async () => {
  world = await World.create();
  const { alice, document, folder, keyEpoch } = await folderWithBobsKey(world);
  const carol = await memberOf(world, alice, "carol");
  const laptop = await world.restartDevice(alice);

  const current = world;
  const first = await writesOf(laptop, () =>
    current.shareWithUser(alice, folder, carol),
  );
  expect(first).toEqual([NEW_KEY]);
  expect(await world.keyEpoch(alice, folder)).toBe(keyEpoch + 1);
  await expectAccess(world, document);
}, 300_000);

test("a hidden folder that is moved needs one more new key, not one per move", async () => {
  world = await World.create();
  const { alice, document, folder, keyEpoch } = await folderWithBobsKey(world);
  const shelves = [];
  for (const name of ["First", "Second", "Third"]) {
    shelves.push(await world.createFolder(alice, world.root(alice), name));
  }

  const current = world;
  const newKeys: number[] = [];
  for (const shelf of shelves) {
    const writes = await writesOf(firstDevice(alice), async () => {
      await current.moveFolder(alice, folder, shelf);
      await current.editDocument(alice, document, `in ${shelf.name}`);
    });
    newKeys.push(writes.filter((write) => write === NEW_KEY).length);
  }
  expect(newKeys).toEqual([1, 0, 0]);
  // Every move makes a new key as well.
  expect(await world.keyEpoch(alice, folder)).toBe(keyEpoch + 4);
  await expectAccess(world, document);
}, 300_000);

test("a group that loses a hidden folder cannot read what is written later", async () => {
  world = await World.create();
  const { alice, document, folder, keyEpoch, team } = await folderWithBobsKey(
    world,
    ["carol"],
  );
  await expectAccess(world, document);
  // Alice deleted the folder, so the group has given up its grant. The folder still names
  // the group, and the server takes no other change of the group until that is settled.
  const dave = await memberOf(world, alice, "dave");
  await expect(world.addToGroup(alice, team, dave)).rejects.toThrow();
  const { history } = firstDevice(alice).transport;
  expect(
    history.findLast(({ status }) => status === 409)?.responseBody,
  ).toEqual(
    expect.objectContaining({
      error: expect.stringContaining("every stale container grant"),
    }),
  );

  const current = world;
  const writes = await writesOf(firstDevice(alice), () =>
    current.revoke(alice, folder, team),
  );
  // The new key comes with the revocation, not in a request before it.
  expect(writes).toEqual([]);
  expect(await world.keyEpoch(alice, folder)).toBe(keyEpoch + 1);
  await world.editDocument(alice, document, "after the group lost it");
  await expectAccess(world, document);
  await world.addToGroup(alice, team, dave);
}, 300_000);

// The server takes no change of a folder that cites an older state of any of its
// groups, also if the change is about somebody else.
test.each(["a person", "another group"])(
  "%s loses a hidden folder after the folder got its new key",
  async (who) => {
    world = await World.create();
    const current = world;
    const { alice, document, folder, guest, keyEpoch } =
      await folderWithBobsKey(world, [], async (owner, shared) => {
        if (who === "a person") {
          const carol = await memberOf(current, owner, "carol");
          await current.shareWithUser(owner, shared, carol);
          return carol;
        }
        const office = await groupOfCarol(current, owner);
        await current.shareWithGroup(owner, shared, office, "read");
        return office;
      });
    if (!guest) throw new Error("expected somebody to revoke");

    const writes = await writesOf(firstDevice(alice), () =>
      current.revoke(alice, folder, guest),
    );
    expect(writes).toEqual([NEW_KEY]);
    // The revocation makes a new key as well.
    expect(await world.keyEpoch(alice, folder)).toBe(keyEpoch + 2);
    await world.editDocument(alice, document, "after the guest lost it");
    await expectAccess(world, document);
  },
  300_000,
);
