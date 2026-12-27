import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import type { ObservedRequest } from "../harness/transport";
import { until } from "../harness/until";
import { type User, World } from "../harness/world";

let world: World | null = null;
const removedDevices: Device[] = [];
afterEach(() => {
  world?.dispose();
  world = null;
  for (const device of removedDevices.splice(0)) device.dispose();
});

const isMove = ({ method, path }: ObservedRequest) =>
  method === "POST" && path.endsWith("/move");

function moveAnswers(device: Device): (string | number | undefined)[] {
  return device.transport.history
    .filter(isMove)
    .map(({ errorCode, status }) => errorCode ?? status);
}

async function queuedChanges(device: Device): Promise<number> {
  const pending = await device.sdk.containerContents
    .documentQueries()
    .listPendingWrites();
  return pending.filter(({ objectKind }) => objectKind === "container").length;
}

function laptopOf(user: User): Device {
  const [laptop] = user.devices;
  if (!laptop) throw new Error(`expected a first device of ${user.name}`);
  return laptop;
}

/**
 * Alice's folders on her laptop, and optionally a phone of hers that holds them.
 * A change of Plans carries a new key for Inside once Deeper is shared, as Inside
 * lies between them.
 */
async function start(options?: {
  readonly depth?: 1 | 2 | 3;
  readonly persistentAlice?: boolean;
  readonly persistentCarol?: boolean;
  readonly withPhone?: boolean;
}) {
  const depth = options?.depth ?? 3;
  const withPhone = options?.withPhone ?? true;
  world = await World.create({ fastLaneBackoff: true });
  const alice = await world.register("alice", {
    persistent: options?.persistentAlice,
  });
  const carol = await world.register("carol", {
    persistent: options?.persistentCarol,
  });
  const plans = await world.createFolder(alice, world.root(alice), "Plans");
  const inside =
    depth >= 2 ? await world.createFolder(alice, plans, "Inside") : undefined;
  const deeper =
    depth >= 3 && inside
      ? await world.createFolder(alice, inside, "Deeper")
      : undefined;
  const shelf = await world.createFolder(alice, world.root(alice), "Shelf");
  const document = await world.createDocument(alice, plans, "in Plans");
  const note = inside
    ? await world.createDocument(alice, inside, "in Inside")
    : undefined;
  const lowest = deeper
    ? await world.createDocument(alice, deeper, "in Deeper")
    : undefined;
  const phone = withPhone ? await world.newDevice(alice) : undefined;
  if (phone) {
    for (const folder of [plans, inside, deeper]) {
      if (folder) await phone.holdFolder(folder.id);
    }
  }
  return {
    alice,
    carol,
    deeper,
    document,
    inside,
    lowest,
    note,
    phone,
    plans,
    shelf,
    world,
  };
}

// A moved folder gets a new key, which goes to everybody whom the folder is shared with.
// Only the phone has read Carol's keys.
for (const shared of ["plans", "inside"] as const) {
  test(`a folder moves after another device shared ${shared === "plans" ? "it" : "one below it"}`, async () => {
    const it = await start({ depth: shared === "plans" ? 2 : 3 });
    const { alice, carol, document, note, phone, plans, shelf, world } = it;
    if (!phone || !note) throw new Error("expected phone and Inside note");
    const target = shared === "plans" ? plans : it.inside;
    if (!target) throw new Error("expected target folder");
    await world.addToOrganization(alice, carol, phone);
    await world.shareWithUser(alice, target, carol, phone);
    if (shared === "inside") {
      if (!it.deeper) throw new Error("expected Deeper folder");
      await world.shareWithUser(alice, it.deeper, carol, phone);
    }
    const laptop = laptopOf(alice);
    await world.moveFolder(alice, plans, shelf);

    expect(moveAnswers(laptop).at(-1)).toBe(200);
    expect(await queuedChanges(laptop)).toBe(0);
    await expectAccess(world, document);
    await expectAccess(world, note);
    if (shared === "inside") {
      if (!it.lowest) throw new Error("expected Deeper note");
      await expectAccess(world, it.lowest);
    }
    expectNoSecurityIncidents(world);
  }, 240_000);
}

// The sync keeps people's keys in memory only.
test("a shared folder moves after a restart of the device that shared it", async () => {
  const { alice, carol, document, plans, shelf, world } = await start({
    depth: 1,
    persistentAlice: true,
    withPhone: false,
  });
  await world.addToOrganization(alice, carol);
  await world.shareWithUser(alice, plans, carol);
  const laptop = await world.restartDevice(alice);
  await world.moveFolder(alice, plans, shelf);

  expect(moveAnswers(laptop)).toEqual([200]);
  expect(await queuedChanges(laptop)).toBe(0);
  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}, 240_000);

/** Alice writes in all three folders, which Bob must not read. */
async function writeWithoutBob(it: Awaited<ReturnType<typeof start>>) {
  const { alice, document, lowest, note, world } = it;
  if (!note || !lowest) throw new Error("expected all three documents");
  for (const written of [document, note, lowest]) {
    await world.editDocument(alice, written, "written without Bob");
    await expectAccess(world, written);
  }
  expectNoSecurityIncidents(world);
}

// Inside gets a new key as well, and the page names only the people of the folder that it
// revokes. The server asks for that key when it refuses the first request, so the laptop has
// not read who signed Inside either if that was the phone. Whoever sees an error may not try
// again, and the person would keep the access.
for (const by of ["phone", "laptop"] as const) {
  test(`a share ends although the ${by} shared the folders below with somebody else`, async () => {
    const it = await start({ depth: 3, withPhone: by === "phone" });
    const { alice, carol, deeper, inside, phone, plans, world } = it;
    if (!inside || !deeper) throw new Error("expected Inside and Deeper");
    const bob = await world.register("bob");
    await world.addToOrganization(alice, bob);
    await world.shareWithUser(alice, plans, bob);
    const sharing = by === "phone" ? phone : laptopOf(alice);
    if (!sharing) throw new Error("expected sharing device");
    await world.addToOrganization(alice, carol, sharing);
    await world.shareWithUser(alice, inside, carol, sharing);
    await world.shareWithUser(alice, deeper, carol, sharing);
    const before = await world.keyEpoch(alice, inside);
    await world.revoke(alice, plans, bob);

    expect(await world.keyEpoch(alice, inside)).toBe(before + 1);
    await writeWithoutBob(it);
  }, 240_000);
}

/** `value` without the entries in its lists that are about a share of `userId`. */
function withoutSharesOf(value: unknown, userId: string): unknown {
  if (Array.isArray(value)) {
    return value
      .filter((entry) => {
        const { subjectId, subjectType } = Object(entry);
        return subjectType !== "user" || subjectId !== userId;
      })
      .map((entry) => withoutSharesOf(entry, userId));
  }
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      withoutSharesOf(entry, userId),
    ]),
  );
}

// The page reads whoever the server's list of shares names.
test("a member leaves a group although the list of shares lacks somebody", async () => {
  const it = await start();
  const { alice, carol, deeper, inside, phone, plans, world } = it;
  if (!inside || !deeper || !phone) {
    throw new Error("expected full folder hierarchy and phone");
  }
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const team = await world.createGroup(alice, "Team");
  await world.addToGroup(alice, team, bob);
  await world.shareWithGroup(alice, plans, team, "write");
  await world.addToOrganization(alice, carol, phone);
  await world.shareWithUser(alice, inside, carol, phone);
  await world.shareWithUser(alice, deeper, carol, phone);
  // Carol (unpinned on Alice's laptop) also creates a child folder below Inside
  // (signed by Carol), exercising SignersUnread + PeopleUnread in append_carried_descendants.
  await laptopOf(carol).holdFolder(inside.id);
  const carolsFolder = await world.createFolder(carol, inside, "Carols");
  const carolsNote = await world.createDocument(
    carol,
    carolsFolder,
    "by Carol",
  );
  await phone.holdFolder(carolsFolder.id);
  await world.shareWithUser(alice, carolsFolder, carol, phone);
  laptopOf(alice).transport.rewriteResponses(
    ({ path }) => path.includes("/read-model"),
    (body) => withoutSharesOf(body, carol.userId),
  );
  const before = await world.keyEpoch(alice, inside);
  await world.removeFromGroup(alice, team, bob);

  expect(await world.keyEpoch(alice, inside)).toBe(before + 1);
  await writeWithoutBob(it);
  await expectAccess(world, carolsNote);
}, 240_000);

interface DeviceStates {
  readonly head: { readonly version: number; readonly stateHash: string };
  readonly links: readonly {
    readonly state: { readonly prevStateHash: string };
  }[];
}

/** The devices of a person as they were before the last change. */
function beforeTheLastChange(body: unknown): unknown {
  const { head, links } = body as DeviceStates;
  const last = links.at(-1);
  if (!last) throw new Error("expected the devices of a person");
  return {
    head: {
      ...head,
      stateHash: last.state.prevStateHash,
      version: head.version - 1,
    },
    links: links.slice(0, -1),
  };
}

// The device that Carol removed still has her older key. The folder names the devices that she
// has now, so a server that hides the change gets no key from the laptop.
test("a folder does not move with an older key of somebody than it names", async () => {
  const { alice, carol, document, phone, plans, shelf, world } = await start({
    depth: 1,
    persistentCarol: true,
  });
  if (!phone) throw new Error("expected phone");
  const remaining = await world.restartDevice(carol);
  const lost = await world.restartDevice(
    carol,
    await world.newDevice(carol, { persistent: true }),
  );
  const sessions = await lost.sdk.session.listSessions();
  const lostId = sessions.find(({ isCurrent }) => isCurrent)?.deviceId;
  if (!lostId) throw new Error("expected the ID of Carol's second device");
  expect(await remaining.sdk.devices.remove(lostId)).toMatchObject({
    status: "removed",
  });
  removedDevices.push(...carol.devices.splice(carol.devices.indexOf(lost), 1));

  const laptop = laptopOf(alice);
  let isHonest = false;
  laptop.transport.rewriteResponses(
    ({ path }) => path.startsWith(`/auth/device-states/${carol.userId}`),
    (body) => (isHonest ? body : beforeTheLastChange(body)),
  );
  await world.addToOrganization(alice, carol, phone);
  await world.shareWithUser(alice, plans, carol, phone);

  const queued = await (await laptop.tree()).moveContainer(plans.id, shelf.id);
  expect(queued).not.toBeNull();
  await until(
    () => laptop.incidents.length > 0,
    "the older devices are noticed",
  );
  expect(moveAnswers(laptop)).toEqual([]);
  expect(await queuedChanges(laptop)).toBe(1);

  isHonest = true;
  await until(
    async () => (await queuedChanges(laptop)) === 0,
    "the queued move finishes once the server is honest",
  );
  world.model.moveContainer(plans.id, shelf.id);
  expect(moveAnswers(laptop)).toEqual([200]);
  await expectAccess(world, document);
}, 300_000);
