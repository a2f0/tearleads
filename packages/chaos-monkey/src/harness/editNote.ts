import type { Device } from "@tearleads/bob-and-alice/harness/device";
import {
  readPreparedDocument,
  readPreparedText,
} from "@tearleads/bob-and-alice/harness/documentReads";
import type {
  SharedDocument,
  User,
  World,
} from "@tearleads/bob-and-alice/harness/world";
import { isOffline } from "./chaosState";
import { hasWaitingEdit } from "./restoredEdits";

/**
 * Adds `line` to the note as `device` shows it, which may be an old text. Only
 * the device has the edit until it returns, so it waits as a refused one does.
 */
async function editOffline(
  world: World,
  document: SharedDocument,
  line: string,
  device: Device,
): Promise<void> {
  const store = await readPreparedDocument(device, world.documentRef(document));
  if (!store) throw device.failure("cannot open the document");
  const before = store.getSnapshot().text;
  const text = `${before}${line}`;
  await store.setText(text);
  if (store.getSnapshot().text !== text) return;
  world.refusedEdits.add(device, document.documentId, before, text);
}

/**
 * Edits `document` as `actor`. An edit replaces the whole note with `line`,
 * except while an edit waits on some device, because it was refused or made
 * offline: then it adds the line, as the waiting edit itself does. Lines of two such edits merge whole, so the model can
 * say what the note must contain once the waiting one is sent.
 */
export async function editNote(
  world: World,
  actor: User,
  document: SharedDocument,
  line: string,
  device?: Device,
): Promise<void> {
  const { documentId } = document;
  const [first] = actor.devices;
  const editor = device ?? first;
  if (!editor) throw new Error(`${actor.name} has no device`);
  if (isOffline(editor)) return editOffline(world, document, line, editor);
  let before = "";
  if (!world.model.canWrite(actor.userId, documentId)) {
    const ref = world.documentRef(document);
    before = (await readPreparedText(editor, ref)) ?? "";
  } else if (hasWaitingEdit(world, document)) {
    before = world.model.latestText(documentId);
  }
  await world.editDocument(actor, document, `${before}${line}`, editor);
}
