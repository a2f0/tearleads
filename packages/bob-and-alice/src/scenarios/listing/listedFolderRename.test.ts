import { afterEach, expect, test } from "bun:test";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import type { Device } from "../../harness/device";
import { readDocument, readFolderName } from "../../harness/documentReads";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { until } from "../../harness/until";
import { World } from "../../harness/world";
import {
  editListedFolders,
  privateAndSharedFolder,
} from "./listedFolder.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/** How many updates `device` sent for `documentId`, accepted or not. */
function sentUpdates(device: Device, documentId: string): number {
  return device.transport.history
    .filter(({ path }) => path === `/documents/${documentId}/sync`)
    .flatMap(({ body }) => {
      const updates = isPlainObject(body)
        ? Reflect.get(body, "outgoingUpdates")
        : null;
      return Array.isArray(updates) ? updates : [];
    }).length;
}

const CASES = [
  { isKnown: true, isNoteRead: true },
  { isKnown: true, isNoteRead: false },
  { isKnown: false, isNoteRead: true },
  { isKnown: false, isNoteRead: false },
];

// Alice has a private folder, and a note that Bob can read. The server names
// that note as the document with the folder's name. When Alice renames the
// folder, the new name must not go into the note, where Bob could read it. It
// goes to the folder's own document, which the signed head names.
for (const { isKnown, isNoteRead } of CASES) {
  const folder = isKnown
    ? "a known folder"
    : "a folder seen for the first time";
  const note = isNoteRead ? "was read" : "was not read";
  test(`the new name of ${folder} never goes to a note that ${note}`, async () => {
    world = await World.create();
    const { alice, root, shared, target } = await privateAndSharedFolder(world);
    const decoy = await world.createDocument(alice, shared, "hello");
    const ref = world.documentRef(decoy);

    let isLying = !isKnown;
    let ownDocumentId = "";
    const [second, edited] = await world.newPreparedDevice(alice, (device) =>
      editListedFolders(device, (listed) => {
        if (listed.id !== target.id) return false;
        ownDocumentId = listed.metadataDocumentId ?? "";
        if (!isLying) return false;
        listed.metadataDocumentId = decoy.documentId;
        return true;
      }),
    );
    await second.holdFolder(target.id);
    if (isNoteRead) await readDocument(second, ref);
    if (isKnown) {
      expect(await readFolderName(second, target.id)).toBe("Private");
      isLying = true;
      // A folder that did not change is not listed again.
      const drawer = await world.createFolder(alice, root, "Drawer");
      await world.moveFolder(alice, target, drawer);
      const tree = await second.tree();
      await until(async () => {
        await tree.refresh();
        return edited() > 0;
      }, "the false listing");
    }
    expect(edited()).toBeGreaterThan(0);

    const tree = await second.tree();
    expect(await tree.renameContainer(target.id, "Salaries")).not.toBeNull();
    await second.idle();
    const isSent = async () => sentUpdates(second, ownDocumentId) > 0;
    await until(isSent, "the new name for the folder's own document", 60_000);

    // A name typed before the old one was read may lose to it: the two count as
    // written at the same time.
    if (isKnown) {
      const third = await world.newDevice(alice);
      await third.holdFolder(target.id);
      const isRenamed = async () =>
        (await readFolderName(third, target.id)) === "Salaries";
      await until(isRenamed, "the folder's new name", 60_000);
    }
    expect(sentUpdates(second, decoy.documentId)).toBe(0);
    expectNoSecurityIncidents(world);
  }, 240_000);
}
