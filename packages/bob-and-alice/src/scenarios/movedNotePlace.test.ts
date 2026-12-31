import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import { readText } from "../harness/documentReads";
import { until } from "../harness/until";
import {
  type Folder,
  heldSummary,
  type SharedDocument,
  type User,
  World,
} from "../harness/world";
import { committedLinks } from "./creates/createRetryAfterPeerChange.testUtils";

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

// Synthetic 409/403/503 placement-move refusals are covered in
// packages/core/crates/tearleads-runtime/src/documents/tests_moved_note_place.rs.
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
