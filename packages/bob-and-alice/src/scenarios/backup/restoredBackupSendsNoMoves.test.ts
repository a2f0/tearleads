import { afterEach, expect, test } from "bun:test";
import { readText } from "../../harness/documentReads";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { heldSummary, World } from "../../harness/world";
import { queueDocumentMove } from "../creates/createRetryAfterPeerChange.testUtils";
import { openPrivateAndSharedFolder } from "../privateAndSharedFolder.testUtils";
import { everythingThatReads, shownPlaces } from "./restoredBackup.testUtils";

keepPersistentDeviceBacking(
  "reloads and restarts devices over restored backups",
);

// A move that waits in a backup would be signed by the device that restores it, and
// anybody can have written it into the file. It would give the people of another folder
// what the server already has. New folders and notes give away only what is in the file.

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

test("a restored device sends no move of the file, and shows everything where it was", async () => {
  const current = await World.create();
  world = current;
  const { alice, peer, privateFolder, sharedFolder } =
    await openPrivateAndSharedFolder(current, {
      peerName: "bob",
      privateName: "Private",
      sharedName: "Shared",
    });
  const drafts = await current.createFolder(
    alice,
    current.root(alice),
    "Drafts",
  );
  const secret = await current.createDocument(
    alice,
    privateFolder,
    "my secret",
  );
  const moved = await current.createDocument(alice, drafts, "to be moved");
  const linked = await current.createDocument(alice, drafts, "to be linked");
  await current.createDocument(alice, sharedFolder, "hello bob");
  const notes = [secret, moved, linked];

  const phone = await current.newDevice(alice);
  for (const note of notes) await readText(phone, current.documentRef(note));
  await phone.idle();
  const author = await current.reloadDevice(alice, phone, false);
  await (await author.tree()).moveContainer(privateFolder.id, sharedFolder.id);
  await queueDocumentMove(author, moved, drafts.id, sharedFolder.id);
  await author.sdk.containerContents.documentLinks().linkDocumentToContainer({
    mergeDocumentSummary: () => undefined,
    note: await heldSummary(author, linked),
    setLinkedContainerIdsForDocument: () => undefined,
    targetContainerId: sharedFolder.id,
  });
  await author.sdk.documents
    .open({ containerId: sharedFolder.id, localId: crypto.randomUUID() })
    .setText("a new note");
  expect(await shownPlaces(author, [secret, moved])).toEqual([
    "Shared",
    "Private",
    "Shared",
  ]);
  const backup = await author.exportBackup();

  const [laptop] = alice.devices;
  if (!laptop) throw new Error("alice has no laptop");
  const unplugged = await current.reloadDevice(alice, laptop, false);
  const { droppedMoveCount } = await unplugged.restoreBackup(backup);
  expect(droppedMoveCount).toBe(3);
  const places = ["/", "Private", "Drafts", "Drafts"];
  const offline = await current.reloadDevice(alice, unplugged, false);
  expect(await shownPlaces(offline, notes)).toEqual(places);
  const online = await current.restartDevice(alice, offline);
  await online.idle();
  expect(await shownPlaces(online, notes)).toEqual(places);
  expect(await everythingThatReads(current, peer)).toEqual([
    "a new note",
    "hello bob",
  ]);

  // The user can still move what was left out.
  await queueDocumentMove(online, moved, drafts.id, sharedFolder.id);
  await online.idle();
  expect(await everythingThatReads(current, peer)).toEqual([
    "a new note",
    "hello bob",
    "to be moved",
  ]);
  expectNoSecurityIncidents(current);
}, 300_000);
