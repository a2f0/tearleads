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

/** Edits the note on the first device until the laptop has read the edit. */
async function readEdit({ alice, laptop, note, world }: MovedNote) {
  const text = "first words, and more";
  await world.editDocument(alice, note, text);
  await until(
    async () => (await readText(laptop, world.documentRef(note))) === text,
    "the laptop to read the edit",
  );
}

/** The folder in which the laptop shows the note. */
async function shownIn({ drafts, laptop, note }: MovedNote) {
  const { containerId } = await heldSummary(laptop, note);
  return containerId === drafts.id ? "Drafts" : "Archive";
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
  await readEdit(setup);
  expect(await shownIn(setup)).toBe("Archive");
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

  laptop.setOnline(true);
  await readEdit(setup);
  const read = await shownIn(setup);
  await arriveIn(setup, archive.id);
  expect({ arrived: await shownIn(setup), offline, read }).toEqual({
    arrived: "Archive",
    offline: "Archive",
    read: "Archive",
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
    async () => (await shownIn(setup)) === "Drafts",
    "the refused note to go back",
  );
  await readEdit(setup);
  expect(await shownIn(setup)).toBe("Drafts");
  expect(await committedLinks(laptop, note)).toEqual([drafts.id]);
}, 240_000);
