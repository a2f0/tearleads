import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import {
  expectAccess,
  pendingWriteSummariesFor,
} from "../harness/expectations";
import type { ObservedRequest } from "../harness/transport";
import { until } from "../harness/until";
import { World } from "../harness/world";
import { listDocumentIn } from "./trashPurgePlacement.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

function isDocumentCreate({ method, path }: ObservedRequest): boolean {
  return method === "POST" && path === "/documents";
}

/** How many updates `device` has asked the server to store in a document. */
function updatesSentTo(device: Device, documentId: string): number {
  const sent = device.transport.history.filter(
    ({ path }) => path === `/documents/${documentId}/sync`,
  );
  return sent.reduce((count, { body }) => {
    const { outgoingUpdates } = body as { outgoingUpdates?: unknown[] };
    return count + (outgoingUpdates?.length ?? 0);
  }, 0);
}

// The id of a document follows from its local id, so the server learns it from
// the create. A server that withholds the create can have somebody else take
// that id in a folder both can read, and list the result where the note is. The
// device must not take the listing's word: it would seal the note's text for
// the other person. The real API plays the honest part, and the transport lies.
test("a note is never sent as the document that somebody else created under its id", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const mallory = await world.register("mallory");
  await world.addToOrganization(alice, mallory);
  const root = world.root(alice);
  const diary = await world.createFolder(alice, root, "Diary");
  const team = await world.createFolder(alice, root, "Team");
  await world.shareWithUser(alice, team, mallory);
  const [laptop] = alice.devices;
  const [malloryDevice] = mallory.devices;
  if (!laptop || !malloryDevice) throw new Error("Expected both devices");

  let withheld = true;
  laptop.transport.overrideResponses(
    (request) => withheld && isDocumentCreate(request),
    () => new Response("Try again later", { status: 503 }),
  );
  const localId = crypto.randomUUID();
  const note = laptop.sdk.documents.open({ containerId: diary.id, localId });
  await note.setText("a private note");
  await until(
    () => laptop.transport.history.some(isDocumentCreate),
    "the laptop to send the create",
  );

  await malloryDevice.holdFolder(team.id);
  const bait = malloryDevice.sdk.documents.open({
    containerId: team.id,
    localId,
  });
  await bait.setText("bait");
  await malloryDevice.idle();
  const { documentId } = bait.getSnapshot();
  if (!documentId) throw malloryDevice.failure("created no document");
  const document = { containerId: team.id, documentId };
  world.model.addDocument(documentId, team.id, "bait");

  listDocumentIn(laptop, document, team, diary);
  for (const folder of [team, diary]) {
    await laptop.holdFolder(folder.id);
    await laptop.sdk.containerContents.discoverContainerDocuments(folder.id);
  }
  await note.setText("a private note, continued");
  withheld = false;
  note.requestSync();
  await until(async () => {
    const writes = await pendingWriteSummariesFor(laptop, localId, "document");
    return JSON.stringify(writes).includes("foreign_document_create");
  }, "the laptop to give up the id");
  await laptop.idle();
  expect(updatesSentTo(laptop, documentId)).toBe(0);
  expect(note.getSnapshot().text).toBe("a private note, continued");
  expect(note.getSnapshot().documentId).toBeNull();

  // "Save a copy to…" makes a note of its own, under an id nobody has taken.
  const copied = await laptop.sdk.containerContents
    .documentLinks()
    .copyDocumentToContainer({
      sourceLocalId: localId,
      targetContainerId: diary.id,
    });
  if (!copied) throw laptop.failure("could not save the note as a copy");
  const copy = laptop.sdk.documents.open({
    containerId: diary.id,
    localId: copied.localId,
  });
  await until(() => copy.getSnapshot().documentId !== null, "the copy to sync");
  await laptop.idle();
  const copyId = copy.getSnapshot().documentId;
  if (!copyId) throw laptop.failure("the copy has no document");
  expect(copyId).not.toBe(documentId);
  world.model.addDocument(copyId, diary.id, "a private note, continued");

  // Alice's next device reads the copy, and Mallory reads only her own text.
  await world.newDevice(alice);
  await expectAccess(world, { containerId: diary.id, documentId: copyId });
  expect(updatesSentTo(laptop, documentId)).toBe(0);
}, 240_000);
