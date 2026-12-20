import { afterEach, expect, test } from "bun:test";
import { readText } from "../harness/documentReads";
import { expectNoSecurityIncidents } from "../harness/expectations";
import type { ObservedRequest } from "../harness/transport";
import { type Folder, World } from "../harness/world";
import {
  createTrashWorld,
  expectGone,
  openPhone,
  requestsOf,
  shownFolder,
  withholdMoves,
} from "./trashPurgePlacement.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const isUnlink = ({ path }: ObservedRequest) => path.endsWith("/unlink");
const isPurge = ({ method, path }: ObservedRequest) =>
  method === "POST" && path.endsWith("/purge");
const deleted = ({ id }: Folder) => `DELETE /containers/${id} 200`;

/** The folder that a request to unlink a document names. */
function unlinkedFolder(body: unknown): string {
  if (
    typeof body === "object" &&
    body !== null &&
    "body" in body &&
    typeof body.body === "object" &&
    body.body !== null &&
    "containerId" in body.body &&
    typeof body.body.containerId === "string"
  ) {
    return body.body.containerId;
  }
  throw new Error("Expected a signed unlink");
}

/**
 * A document in `count` folders of the Trash, by their ids, and in Home if it
 * `survives`. Alice's phone shows it in the one that it is taken out of first:
 * the one after the last that is left for a purge, if it does not survive.
 */
async function setUpLinked(count: number, survives: boolean) {
  world = await World.create();
  const setup = await createTrashWorld(world);
  const { alice, home, trash } = setup;
  const folders: Folder[] = [];
  for (let n = 0; n < count; n += 1) {
    folders.push(await world.createFolder(alice, trash, `Folder ${n}`));
  }
  folders.sort((a, b) => (a.id < b.id ? -1 : 1));
  const first = folders[survives ? 0 : 1];
  if (!first) throw new Error("Expected a first folder");
  const document = await world.createDocument(alice, first, "in folders");
  const phone = await openPhone(setup, [document]);
  withholdMoves(phone);
  const others = folders.filter((folder) => folder !== first);
  for (const folder of survives ? [...others, home] : others) {
    await world.linkDocument(alice, document, folder);
  }
  expect(await shownFolder(phone, document)).toBe(first.id);
  return { alice, document, first, home, others, phone, trash, world };
}

const REFUSALS = {
  "a changed document": [409, { error: "Changed" }],
  "a folder that is gone": [
    404,
    { code: "container_not_found", error: "Not found" },
  ],
  "a forbidden one": [403, { error: "Forbidden" }],
} as const;

for (const [name, [status, answer]] of Object.entries(REFUSALS)) {
  test(`a folder that a document was taken out of goes although the next unlink meets ${name}`, async () => {
    const { document, first, others, phone, trash, world } = await setUpLinked(
      2,
      true,
    );
    let unlinks = 0;
    phone.transport.overrideResponses(isUnlink, () =>
      unlinks++ === 0 ? null : Response.json(answer, { status }),
    );

    const tree = await phone.tree();
    const { requests, result } = await requestsOf(phone, () =>
      tree.emptyTrash(trash.id),
    );
    expect(result).toBe(false);
    expect(requests.filter((request) => request.startsWith("DELETE"))).toEqual([
      deleted(first),
    ]);
    expect(await shownFolder(phone, document)).toBe(others[0]?.id ?? null);
    expectNoSecurityIncidents(world);
  }, 240_000);
}

test("a folder that a document was taken out of goes although its purge is refused", async () => {
  const { document, first, others, phone, trash, world } = await setUpLinked(
    2,
    false,
  );
  phone.transport.overrideResponses(isPurge, () =>
    Response.json({ error: "Changed" }, { status: 409 }),
  );

  const tree = await phone.tree();
  const { requests, result } = await requestsOf(phone, () =>
    tree.emptyTrash(trash.id),
  );
  expect(result).toBe(false);
  expect(requests.filter((request) => request.startsWith("DELETE"))).toEqual([
    deleted(first),
  ]);
  expect(await shownFolder(phone, document)).toBe(others[0]?.id ?? null);
  expectNoSecurityIncidents(world);
}, 240_000);

test("a folder that a document was taken out of goes although its links keep changing", async () => {
  const { alice, document, first, others, phone, trash, world } =
    await setUpLinked(7, true);
  // After the first, the laptop is always faster.
  phone.transport.rewriteRequests(isUnlink, async (body) => {
    const id = unlinkedFolder(body);
    const folder = others.find((other) => other.id === id);
    if (folder) await world.unlinkDocument(alice, document, folder);
    return body;
  });

  const tree = await phone.tree();
  const { requests, result } = await requestsOf(phone, () =>
    tree.emptyTrash(trash.id),
  );
  expect(result).toBe(false);
  expect(requests).toContain(deleted(first));
}, 240_000);

test("a folder goes that another device has just taken the document out of", async () => {
  const { alice, document, first, home, others, phone, trash, world } =
    await setUpLinked(2, true);
  const [second] = others;
  if (!second) throw new Error("Expected a second folder");
  phone.transport.rewriteRequests(isUnlink, async (body) => {
    if (unlinkedFolder(body) === second.id)
      await world.unlinkDocument(alice, document, second);
    return body;
  });

  const tree = await phone.tree();
  const { requests, result } = await requestsOf(phone, () =>
    tree.emptyTrash(trash.id),
  );
  expect(result).toBe(true);
  expect(
    requests.filter((request) => request.startsWith("DELETE")).sort(),
  ).toEqual([deleted(first), deleted(second)].sort());
  expect(await shownFolder(phone, document)).toBe(home.id);
  expectNoSecurityIncidents(world);
}, 240_000);

test("a document in more folders than two runs can take it out of goes in one deletion", async () => {
  const { document, others, phone, trash, world } = await setUpLinked(
    70,
    false,
  );
  const tree = await phone.tree();
  const { requests, result } = await requestsOf(phone, () =>
    tree.emptyTrash(trash.id),
  );
  expect(result).toBe(true);
  // Each takes two requests, and a run has 64.
  expect(
    requests.filter((request) => request.includes("/unlink ")),
  ).toHaveLength(others.length);
  expect(
    requests.filter((request) => request.startsWith("DELETE")),
  ).toHaveLength(others.length + 1);
  await expectGone(phone, document);
  expectNoSecurityIncidents(world);
}, 240_000);

test("a document purged through a group leaves a device that was restarted", async () => {
  world = await World.create();
  const { alice } = await createTrashWorld(world);
  const bob = await world.register("bob");
  const [tablet] = bob.devices;
  if (!tablet) throw new Error("Expected Bob's tablet");
  await world.addToOrganization(alice, bob);
  const group = await world.createGroup(alice, "Admins of Shared");
  await world.addToGroup(alice, group, bob);
  const shared = await world.createFolder(alice, world.root(alice), "Shared");
  const folder = await world.createFolder(alice, shared, "Folder");
  await world.shareWithGroup(alice, shared, group, "admin");
  const document = await world.createDocument(alice, folder, "doomed");
  const phone = await world.newDevice(bob);
  for (const device of [tablet, phone]) {
    await device.holdFolder(folder.id);
    expect(await readText(device, world.documentRef(document))).toBe("doomed");
    await device.idle();
  }
  withholdMoves(phone);
  expect(await (await tablet.tree()).purgeContainer(folder.id)).toBe(true);

  // No read before the proof shows the restarted phone who is in the group.
  const restarted = await world.restartDevice(bob, phone);
  const tree = await restarted.tree();
  const { requests, result } = await requestsOf(restarted, () =>
    tree.purgeContainer(folder.id),
  );
  expect(requests).toContain(`GET /principals/group/${group.id}/policy 200`);
  expect(result).toBe(true);
  await expectGone(restarted, document);
  expectNoSecurityIncidents(world);
}, 240_000);
