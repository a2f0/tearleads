import type { Device } from "@tearleads/bob-and-alice/harness/device";
import { readPreparedText } from "@tearleads/bob-and-alice/harness/documentReads";
import type {
  SharedDocument,
  User,
  World,
} from "@tearleads/bob-and-alice/harness/world";
import { hasWaitingEdit } from "./restoredEdits";

/**
 * Edits `document` as `actor`. An edit replaces the whole note with `line`,
 * except while a refused edit waits on some device: then it adds the line, as the
 * refused edit itself does. Lines of two such edits merge whole, so the model can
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
  let before = "";
  if (!world.model.canWrite(actor.userId, documentId)) {
    const ref = world.documentRef(document);
    before = (await readPreparedText(editor, ref)) ?? "";
  } else if (hasWaitingEdit(world, document)) {
    before = world.model.latestText(documentId);
  }
  await world.editDocument(actor, document, `${before}${line}`, editor);
}
