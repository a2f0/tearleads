import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import { readText } from "../harness/documentReads";
import type { ObservedRequest } from "../harness/transport";
import { until } from "../harness/until";
import {
  type Folder,
  heldSummary,
  type SharedDocument,
  type User,
  World,
} from "../harness/world";
import { committedLinks } from "./createRetryAfterPeerChange.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

interface MovedNote {
  readonly alice: User;
  readonly drafts: Folder;
  readonly laptop: Device;
  readonly note: SharedDocument;
  readonly world: World;
}

/** Alice's note in Drafts, which her laptop, a second device, has read. */
async function setUpNote(): Promise<MovedNote> {
  world = await World.create();
  const alice = await world.register("alice");
  const drafts = await world.createFolder(alice, world.root(alice), "Drafts");
  const note = await world.createDocument(alice, drafts, "first words");
  const laptop = await world.newDevice(alice);
  await laptop.holdFolder(drafts.id);
  expect(await readText(laptop, world.documentRef(note))).toBe("first words");
  await laptop.idle();
  return { alice, drafts, laptop, note, world };
}

/** Moves the note on the laptop, without waiting for the server. */
async function moveNote({ laptop, note }: MovedNote, to: string) {
  const { note: moved } = await laptop.sdk.containerContents
    .documentLinks()
    .moveDocumentToContainer({
      expandNode: () => undefined,
      mergeDocumentSummary: () => undefined,
      note: await heldSummary(laptop, note),
      replaceLinkedContainers: true,
      setLinkedContainerIdsForDocument: () => undefined,
      sourceContainerId: note.containerId,
      targetContainerId: to,
    });
  expect(moved?.containerId).toBe(to);
}

const EDIT = "first words, and more";

/** Edits the note on the first device. */
function editElsewhere({ alice, note, world }: MovedNote) {
  return world.editDocument(alice, note, EDIT);
}

async function readEdit({ laptop, note, world }: MovedNote) {
  await until(
    async () => (await readText(laptop, world.documentRef(note))) === EDIT,
    "the laptop to read the edit",
  );
}

/** The id of the folder in which the laptop shows the note. */
async function shownIn({ laptop, note }: MovedNote) {
  return (await heldSummary(laptop, note)).containerId;
}

async function arriveIn({ laptop, note }: MovedNote, archiveId: string) {
  await until(
    async () => (await committedLinks(laptop, note)).join() === archiveId,
    "the move to reach the server",
  );
  await laptop.idle();
}

/** Answers matching requests of the laptop with this refusal from now on. */
function refuse(
  { laptop }: MovedNote,
  status: number,
  body: { code?: string; error: string },
  matches: (request: ObservedRequest) => boolean,
): void {
  laptop.transport.overrideResponses(matches, () =>
    Response.json(body, { status }),
  );
}

// A read of the note says where the server has it. While the user's own move
// waits, that is the old folder, and the note must not go back there.
test("a note stays in a folder that the server does not have", async () => {
  const setup = await setUpNote();
  const { alice, laptop, world } = setup;
  // The folder waits for its user, and the note's move waits for the folder.
  refuse(
    setup,
    409,
    { code: "container_path_too_deep", error: "max depth" },
    ({ path }) => path === "/containers/with-metadata-document",
  );
  const tree = await laptop.tree();
  const archive = await tree.createChild(world.root(alice).id, "Archive");
  if (!archive) throw laptop.failure("could not create the folder");
  await moveNote(setup, archive.id);
  await editElsewhere(setup);
  await readEdit(setup);
  expect(await shownIn(setup)).toBe(archive.id);
}, 240_000);

test("a note that was moved offline stays there once the device is back", async () => {
  const setup = await setUpNote();
  const { alice, laptop, world } = setup;
  const root = world.root(alice);
  const archive = await world.createFolder(alice, root, "Archive");
  await laptop.holdFolder(archive.id);
  laptop.setOnline(false);
  await moveNote(setup, archive.id);
  const offline = await shownIn(setup);
  await editElsewhere(setup);

  laptop.setOnline(true);
  await readEdit(setup);
  const read = await shownIn(setup);
  await arriveIn(setup, archive.id);
  expect({ arrived: await shownIn(setup), offline, read }).toEqual({
    arrived: archive.id,
    offline: archive.id,
    read: archive.id,
  });
}, 240_000);

// Nothing will carry out a refused move, so the note is shown where it is.
test("a note goes back to its folder when its move is refused for good", async () => {
  const setup = await setUpNote();
  const { alice, drafts, laptop, note, world } = setup;
  const root = world.root(alice);
  const archive = await world.createFolder(alice, root, "Archive");
  await laptop.holdFolder(archive.id);
  refuse(
    setup,
    403,
    { error: "denied" },
    ({ path }) => path === `/documents/${note.documentId}/link`,
  );
  await moveNote(setup, archive.id);
  await until(
    async () => (await shownIn(setup)) === drafts.id,
    "the refused note to go back",
  );
  await editElsewhere(setup);
  await readEdit(setup);
  expect(await shownIn(setup)).toBe(drafts.id);
  expect(await committedLinks(laptop, note)).toEqual([drafts.id]);
}, 240_000);

// The server is unavailable for the folder change only, so the change is tried again after a
// pause. Notes are read during the pause, and the moved note must not go back.
test("a note stays where it was moved while the server cannot take the move", async () => {
  const setup = await setUpNote();
  const { alice, laptop, note, world } = setup;
  const archive = await world.createFolder(alice, world.root(alice), "Archive");
  await laptop.holdFolder(archive.id);
  let isFailing = true;
  let refused = 0;
  laptop.transport.overrideResponses(
    ({ path }) => path === `/documents/${note.documentId}/link`,
    () => {
      if (!isFailing) return null;
      refused += 1;
      return Response.json({ error: "Unavailable" }, { status: 503 });
    },
  );
  await moveNote(setup, archive.id);
  await until(() => refused > 0, "the move to fail");
  await editElsewhere(setup);
  await readEdit(setup);
  expect(await shownIn(setup)).toBe(archive.id);

  isFailing = false;
  // Nothing is restarted: the next try comes within a minute.
  await until(
    async () => (await committedLinks(laptop, note)).join() === archive.id,
    "the move to reach the server",
    90_000,
  );
  await laptop.idle();
  expect(await shownIn(setup)).toBe(archive.id);
}, 240_000);
