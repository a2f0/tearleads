import { expect } from "bun:test";
import type { DocumentStore } from "@tearleads/client-sdk";
import type { AttachedFile } from "./accessModel";
import { attachAndBind, detachAttachmentAndWait } from "./attachments";
import type { Device } from "./device";
import { openLocalCopy, readPreparedDocument } from "./documentReads";
import { trace } from "./trace";
import { until } from "./until";
import type { SharedDocument, World } from "./world";

/** A file as a device holds it. Without its bytes, `text` is null. */
interface HeldFile {
  readonly name: string;
  readonly text: string | null;
}

/** The files that `device` shows in `store`, by name. */
async function heldFiles(
  device: Device,
  store: DocumentStore,
): Promise<readonly HeldFile[]> {
  const { attachments, attachmentStorageKeyBySlotId } = store.getSnapshot();
  const files = attachments.map(async ({ name, slotId }) => {
    const key = attachmentStorageKeyBySlotId[slotId];
    const bytes = key ? await device.sdk.blobs.store.readBytes(key) : null;
    return { name, text: bytes ? new TextDecoder().decode(bytes) : null };
  });
  return (await Promise.all(files)).sort((one, other) =>
    one.name < other.name ? -1 : 1,
  );
}

/** Opens the note on `device`, also if the server has to prepare it first. */
async function openPrepared(
  world: World,
  device: Device,
  document: SharedDocument,
): Promise<DocumentStore> {
  const ref = world.documentRef(document);
  const store = await readPreparedDocument(device, ref);
  if (!store) throw device.failure("cannot open the document");
  return store;
}

/** Pulls the note until `isDone`, or for as long as a read may take. */
function pullUntil(
  store: DocumentStore,
  isDone: () => boolean | Promise<boolean>,
  label: string,
): Promise<void> {
  return until(async () => {
    if (await isDone()) return true;
    await store
      .requestRemoteSyncAndWait(new AbortController().signal)
      .catch(() => false);
    return isDone();
  }, label);
}

/** Attaches `file` to the note on `device`, whose user may write to it. */
export async function attachFile(
  world: World,
  device: Device,
  document: SharedDocument,
  file: AttachedFile,
): Promise<void> {
  trace("attachFile");
  const { documentId } = document;
  const store = await openPrepared(world, device, document);
  await pullUntil(
    store,
    () => store.getSnapshot().canAttach,
    `${device.label} to let its user attach a file`,
  );
  await attachAndBind(device, store, documentId, file.name, file.text);
  world.model.attachFile(documentId, file);
}

/** Detaches the file called `name` on `device`, whose user may write. */
export async function detachFile(
  world: World,
  device: Device,
  document: SharedDocument,
  name: string,
): Promise<void> {
  trace("detachFile");
  const { documentId } = document;
  const store = await openPrepared(world, device, document);
  const slot = () =>
    store.getSnapshot().attachments.find((item) => item.name === name);
  await pullUntil(
    store,
    () => slot() !== undefined && store.getSnapshot().canAttach,
    `${device.label} to let its user detach ${name}`,
  );
  const slotId = slot()?.slotId;
  if (!slotId) throw device.failure(`shows no ${name}`);
  const label = `${device.label} to detach ${name}`;
  await detachAttachmentAndWait(device, store, documentId, slotId, label);
  world.model.detachFile(documentId, name);
}

/** Fails if `device` has a file of the note, or its name, not in `mayHave`. */
export async function expectNoFileLeak(
  device: Device,
  { documentId }: SharedDocument,
  mayHave: readonly AttachedFile[],
): Promise<void> {
  const store = await openLocalCopy(device, documentId);
  const held = store ? await heldFiles(device, store) : [];
  const leaked = held.filter(
    ({ name, text }) =>
      !mayHave.some(
        (file) => file.name === name && (text === null || text === file.text),
      ),
  );
  expect({ device: device.label, leaked }).toEqual({
    device: device.label,
    leaked: [],
  });
}

/**
 * Every device whose user may read the note has just its files, with every byte.
 * Anyone else has none that was attached after they lost access, and neither has
 * a device that `isAway` names any that its user could never read.
 */
export async function expectFiles(
  world: World,
  document: SharedDocument,
  isAway: (device: Device) => boolean = () => false,
): Promise<void> {
  const { documentId } = document;
  const { model } = world;
  const files = model.attachedFiles(documentId);
  const check = async (device: Device): Promise<void> => {
    const isReader = model.canRead(device.userId, documentId);
    if (isAway(device) || !isReader) {
      // Whoever lost access asks the server for the note once more.
      if (!isAway(device)) {
        await readPreparedDocument(device, world.documentRef(document));
      }
      const seen = model.filesVisibleWithoutAccess(device.userId, documentId);
      return expectNoFileLeak(device, document, seen);
    }
    const store = await openPrepared(world, device, document);
    // Null until they could be read, which is not the same as none.
    const held: { files: readonly HeldFile[] | null } = { files: null };
    await pullUntil(
      store,
      async () => {
        held.files = await heldFiles(device, store);
        return Bun.deepEquals(held.files, files);
      },
      "the files",
    ).catch(() => undefined);
    expect({ device: device.label, files: held.files }).toEqual({
      device: device.label,
      files: [...files],
    });
  };
  await Promise.all(
    world.allUsers.flatMap(({ devices }) => devices).map(check),
  );
}
