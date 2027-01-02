import { expect } from "bun:test";
import type { Device } from "./device";
import { localDocumentText, readText } from "./documentReads";
import { assertNoLeak } from "./expectations";
import { trace } from "./trace";
import { until } from "./until";
import type { Folder, SharedDocument, User, World } from "./world";
import { heldSummary, primary } from "./worldHelpers";

/** Deletes `document` for good, as an admin of the only folder it is in. */
export async function purgeDocument(
  world: World,
  actor: User,
  document: SharedDocument,
): Promise<void> {
  trace("purgeDocument");
  const device = primary(actor);
  const note = await heldSummary(device, document);
  const links = device.sdk.containerContents.documentLinks();
  if ((await links.purgeDocument({ note })) === null) {
    throw device.failure("could not purge the note");
  }
  await device.idle();
  world.model.purgeDocument(document.documentId);
}

/** How often somebody tries to purge a folder that others are changing. */
const PURGE_TRIES = 3;

/**
 * Deletes `folder` and all that is in it for good. The device goes by what it
 * shows, and keeps what is not as it shows it, for example because somebody else
 * has just moved it out. Its user then looks at the folder again and repeats it.
 */
export async function purgeFolder(
  world: World,
  actor: User,
  folder: Folder,
): Promise<void> {
  trace("purgeFolder");
  const device = primary(actor);
  const tree = await device.tree();
  for (let tries = 1; !(await tree.purgeContainer(folder.id)); tries += 1) {
    if (tries === PURGE_TRIES) {
      throw device.failure(`could not purge ${folder.name}`);
    }
    await tree.refresh();
    for (const { id } of tree.getSnapshot().nodes) {
      await device.sdk.containerContents.discoverContainerDocuments(id);
    }
    await device.idle();
  }
  await device.idle();
  world.model.purgeContainer(folder.id);
}

/**
 * Whether `device` has learned that `documentId` was purged: it has no copy of it
 * any more, or keeps one only for an edit that it could not send.
 */
async function knowsOfPurge(
  device: Device,
  documentId: string,
): Promise<boolean> {
  const localId =
    await device.sdk.documents.findLocalIdByDocumentId(documentId);
  if (!localId) return true;
  const state = await device.sdk.containerContents
    .documentQueries()
    .loadDocumentSyncState(localId);
  return state?.refusalCode === "remotely_purged";
}

/**
 * Every device whose user learns that `document` was purged loses its copy, unless
 * it has an edit that it did not send: then it keeps that text, and never sends it.
 * Anyone else, and a device that `isAway` names, may still have what its user could
 * read before.
 */
export async function expectPurged(
  world: World,
  document: SharedDocument,
  isAway: (device: Device) => boolean = () => false,
): Promise<void> {
  const { documentId } = document;
  const readers = world.model.purgedFor(documentId);
  if (!readers) throw new Error("The note was not purged");
  for (const device of world.allUsers.flatMap(({ devices }) => devices)) {
    const isTold = readers.has(device.userId) && !isAway(device);
    if (isTold) {
      await until(async () => {
        if (await knowsOfPurge(device, documentId)) return true;
        await readText(device, { containerIds: [], documentId });
        return knowsOfPurge(device, documentId);
      }, `${device.label} to learn that the note was purged`);
    }
    const text = await localDocumentText(device, documentId);
    trace(`${device.label} purged read=${text}`);
    assertNoLeak(world, document, device, text);
    if (!isTold) continue;
    const kept = world.refusedEdits.on(device, documentId);
    const lines = new Set(text?.split("\n"));
    expect({
      device: device.label,
      hasCopy: text !== null,
      lost: [...kept.lines].filter((line) => !lines.has(line)),
    }).toEqual({
      device: device.label,
      hasCopy: kept.texts.size > 0,
      lost: [],
    });
  }
}

/** No device that is not away shows `folder` any more. */
export async function expectFolderGone(
  world: World,
  folder: Folder,
  isAway: (device: Device) => boolean = () => false,
): Promise<void> {
  for (const device of world.allUsers.flatMap(({ devices }) => devices)) {
    if (isAway(device)) continue;
    const tree = await device.tree();
    const isShown = () =>
      tree.getSnapshot().nodes.some(({ id }) => id === folder.id);
    await until(
      async () => !isShown() || ((await tree.refresh()) && !isShown()),
      `${device.label} to drop ${folder.name}`,
    );
  }
}
