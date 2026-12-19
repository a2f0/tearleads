import { afterEach, expect, test } from "bun:test";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import { type User, World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/** Folders `a` > `b` > `c` in the user's root, with a document in `c`. */
async function createChain(current: World, owner: User, name: string) {
  const a = await current.createFolder(owner, current.root(owner), `a${name}`);
  const b = await current.createFolder(owner, a, `b${name}`);
  const c = await current.createFolder(owner, b, `c${name}`);
  const document = await current.createDocument(owner, c, `v1 ${name}`);
  return { a, b, c, document };
}

// A share cites the current head of every folder above its target. When one of
// them changes while the share is on its way, the API refuses it, and the
// device plans it again from a fresh projection rather than failing (#2647).
//
// The first chain forces nothing. Its group share should make this device
// re-cite `b` and `c`, which could change a head while the user share is on
// its way. Today the device sends no such re-cite (#4105), so this chain meets
// the race again only once that is fixed. On the second chain another device
// makes the change, held to that order at the proxy.
test("a user share right after a group share above it lands", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  const dave = await world.register("dave");
  for (const member of [bob, dave]) {
    await world.addToOrganization(alice, member);
  }
  const team = await world.createGroup(alice, "Team");
  await world.addToGroup(alice, team, bob);

  const after = await createChain(world, alice, "after");
  await world.shareWithGroup(alice, after.a, team, "write");
  await world.shareWithUser(alice, after.c, dave);
  await world.editDocument(dave, after.document, "v2 dave after");
  await world.editDocument(bob, after.document, "v3 bob after");
  await expectAccess(world, after.document);

  const during = await createChain(world, alice, "during");
  await world.shareWithGroup(alice, during.a, team, "write");
  const peer = await world.newDevice(alice);
  await peer.holdFolder(during.b.id);
  const [device] = alice.devices;
  if (!device) throw new Error("alice has no device");
  const sharePath = `/containers/${during.c.id}/share`;
  const planned = device.transport.hold(
    "before-request",
    ({ path }) => path === sharePath,
  );
  const userShare = world.shareWithUser(alice, during.c, dave).then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  // A share that fails before it is sent must not hide behind the gate's wait.
  await Promise.race([planned.wait(), userShare]);
  await world.shareWithUser(alice, during.b, bob, peer);
  planned.release();
  expect(await userShare).toEqual({ ok: true });
  expect(
    device.transport.history
      .filter(({ path }) => path === sharePath)
      .map(({ errorCode, status }) => ({ errorCode, status })),
  ).toEqual([
    { errorCode: "container_mutation_state_stale", status: 409 },
    { errorCode: undefined, status: 200 },
  ]);
  await world.editDocument(dave, during.document, "v2 dave during");
  await world.editDocument(bob, during.document, "v3 bob during");
  await expectAccess(world, during.document);
  expectNoSecurityIncidents(world);
}, 300_000);
