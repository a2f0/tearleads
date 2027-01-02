import {
  attachFile,
  detachFile,
} from "@tearleads/bob-and-alice/harness/worldAttachments";
import {
  type ChaosState,
  findDevice,
  isOffline,
  named,
  namedDevice,
} from "./chaosState";
import type { OperationHandlers } from "./operationHandler";

/** The names of the files that are attached to `document` now. */
export function filesOf(
  { documents, world }: ChaosState,
  document: string,
): readonly string[] {
  const note = documents.get(document);
  if (!note) return [];
  return world.model.attachedFiles(note.documentId).map(({ name }) => name);
}

/** Whether `device` is online and its user may write to `document`. */
function mayChangeFiles(
  state: ChaosState,
  { device: label, document }: { device: string; document: string },
): boolean {
  const note = state.documents.get(document);
  const found = findDevice(state, label);
  return (
    note !== undefined &&
    found !== null &&
    !isOffline(found.device) &&
    state.world.model.canWrite(found.user.userId, note.documentId)
  );
}

/** Files in the notes. Only a device with a network changes them so far. */
export const fileHandlers: OperationHandlers<"attachFile" | "detachFile"> = {
  attachFile: {
    canApply: (state, operation) =>
      mayChangeFiles(state, operation) &&
      !filesOf(state, operation.document).includes(operation.file),
    run(state, { device, document, file, line }) {
      const note = named(state.documents, document);
      return attachFile(state.world, namedDevice(state, device).device, note, {
        name: file,
        text: line,
      });
    },
  },
  detachFile: {
    canApply: (state, operation) =>
      mayChangeFiles(state, operation) &&
      filesOf(state, operation.document).includes(operation.file),
    run(state, { device, document, file }) {
      const note = named(state.documents, document);
      const { device: editor } = namedDevice(state, device);
      return detachFile(state.world, editor, note, file);
    },
  },
};
