import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import { readText } from "../harness/documentReads";
import { expectNoSecurityIncidents } from "../harness/expectations";
import { until } from "../harness/until";
import { type User, World } from "../harness/world";

// An install with the key of an account and an empty database has a root of its
// own. The first sign-in merges it into the account's, whose reader is the Admins
// group. What was written before goes there without a question if Alice is alone
// in that group, and waits for her answer if she is not.

const TIMEOUT_MS = 180_000;

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

interface Written {
  readonly folderId: string;
  /** The text of each note, by its local ID. */
  readonly notes: ReadonlyMap<string, string>;
}

/** Writes a folder, a note beside it and a note in it. */
async function writeOffline(device: Device): Promise<Written> {
  device.setOnline(false);
  const { containerId: root } =
    await device.sdk.session.bootstrapLocalRootContainer();
  const folder = await (await device.tree()).createChild(root, "Drafts");
  if (!folder) throw device.failure("could not create the folder");
  const notes = new Map<string, string>();
  for (const containerId of [root, folder.id]) {
    const localId = crypto.randomUUID();
    const text = containerId === root ? "beside it" : "in the folder";
    await device.sdk.documents.open({ containerId, localId }).setText(text);
    notes.set(localId, text);
  }
  await device.idle();
  return { folderId: folder.id, notes };
}

/** A new install of the user, who writes on it and then signs in. */
async function writeThenSignIn(current: World, user: User) {
  const tablet = await current.openBlankDevice("alice-tablet", user);
  const written = await writeOffline(tablet);
  tablet.setOnline(true);
  expect(await tablet.sdk.session.login()).toBe(true);
  current.attachDevice(user, tablet);
  return { tablet, written };
}

const pendingWrites = (device: Device) =>
  device.sdk.containerContents.documentQueries().listPendingWrites();

/** The other device of the user gets the folder and both notes. */
async function expectOnOtherDevice(
  user: User,
  tablet: Device,
  { folderId, notes }: Written,
): Promise<void> {
  await until(
    async () => (await pendingWrites(tablet)).length === 0,
    "everything to be uploaded",
    30_000,
  );
  const [laptop] = user.devices;
  if (!laptop) throw new Error("expected the first device");
  await laptop.holdFolder(folderId);
  const containerIds = [laptop.rootContainerId, folderId];
  for (const [localId, text] of notes) {
    const { documentId } = tablet.sdk.documents.open({ localId }).getSnapshot();
    if (!documentId) throw tablet.failure(`did not upload "${text}"`);
    expect(await readText(laptop, { containerIds, documentId })).toBe(text);
  }
}

test(
  "what a user writes before the first sign-in is uploaded without a question",
  async () => {
    world = await World.create();
    const alice = await world.register("alice");
    const { tablet, written } = await writeThenSignIn(world, alice);
    await expectOnOtherDevice(alice, tablet, written);
    expectNoSecurityIncidents(world);
  },
  TIMEOUT_MS,
);

test(
  "it waits for the user if somebody else reads the root",
  async () => {
    world = await World.create();
    const alice = await world.register("alice");
    const bob = await world.register("bob");
    const [laptop] = alice.devices;
    const directory = await laptop?.sdk.organizations.loadDirectoryAndGroups();
    const admins = directory?.groups.find(
      ({ isBuiltin, name }) => isBuiltin && name === "Admins",
    );
    if (!admins) throw new Error("expected an Admins group");
    world.model.addGroup(admins.groupId, [alice.userId]);
    await world.addToOrganization(alice, bob);
    const group = { id: admins.groupId, name: admins.name };
    await world.addToGroup(alice, group, bob);

    const { tablet, written } = await writeThenSignIn(world, alice);
    const queries = tablet.sdk.containerContents.documentQueries();
    const held = async () =>
      (await pendingWrites(tablet)).filter(({ heldPlace }) => heldPlace);
    await until(
      async () => (await held()).length > 0,
      "the question to be asked",
      30_000,
    );
    await tablet.idle();
    for (const localId of written.notes.keys()) {
      const note = tablet.sdk.documents.open({ localId });
      expect(note.getSnapshot().documentId).toBeNull();
    }

    // Each answer can bring up the next question: a note in a folder that is not
    // uploaded yet has no signed place.
    await until(
      async () => {
        for (const { heldPlace, localId, objectKind } of await held()) {
          const heldPath = heldPlace?.heldPath ?? "";
          await queries.confirmHeldPlace({ heldPath, localId, objectKind });
        }
        await tablet.idle();
        return (await pendingWrites(tablet)).length === 0;
      },
      "the answers to send everything",
      60_000,
    );
    await expectOnOtherDevice(alice, tablet, written);
    expectNoSecurityIncidents(world);
  },
  TIMEOUT_MS,
);
