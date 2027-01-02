import { expect } from "bun:test";
import type { Device } from "./device";
import { localDocumentText, readText } from "./documentReads";
import { assertNoLeak } from "./expectations";
import { trace } from "./trace";
import { until } from "./until";
import type { Folder, SharedDocument, User, World } from "./world";
import { expectNoFileLeak } from "./worldAttachments";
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

const UNPROVEN = "Remote document deletion is missing its signed purge proof";

/** Whether `device` says that the server calls `documentId` gone without proof. */
async function saysUnproven(
  device: Device,
  documentId: string,
): Promise<boolean> {
  const reply = await device.engine.dispatch({ method: "syncStatus" });
  if (reply.kind !== "syncStatus") return false;
  return reply.status.lastLaneErrors?.[`doc:${documentId}`] === UNPROVEN;
}

/**
 * Every device whose user learns that `document` was purged loses its copy, unless
 * it has an edit that it did not send: then it keeps that text, and never sends it.
 * One that may refuse the proof can keep its copy too, but has to report that.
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
  const mayRefuse = world.model.mayRefusePurge(documentId);
  const isSettled = async (device: Device) =>
    (await knowsOfPurge(device, documentId)) ||
    (mayRefuse && (await saysUnproven(device, documentId)));
  for (const device of world.allUsers.flatMap(({ devices }) => devices)) {
    const isTold = readers.has(device.userId) && !isAway(device);
    if (isTold) {
      await until(async () => {
        if (await isSettled(device)) return true;
        await readText(device, { containerIds: [], documentId });
        return isSettled(device);
      }, `${device.label} to learn that the note was purged`).catch(() => {
        throw device.failure("did not learn that the note was purged");
      });
    }
    const text = await localDocumentText(device, documentId);
    trace(`${device.label} purged read=${text}`);
    assertNoLeak(world, document, device, text);
    const files = world.model.filesVisibleWithoutAccess(
      device.userId,
      documentId,
    );
    await expectNoFileLeak(device, document, files);
    if (!isTold) continue;
    const kept = world.refusedEdits.on(device, documentId);
    const isRefused = mayRefuse && (await saysUnproven(device, documentId));
    const lines = new Set(text?.split("\n"));
    expect({
      device: device.label,
      hasCopy: text !== null,
      lost: [...kept.lines].filter((line) => !lines.has(line)),
    }).toEqual({
      device: device.label,
      hasCopy: kept.texts.size > 0 || (isRefused && text !== null),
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
