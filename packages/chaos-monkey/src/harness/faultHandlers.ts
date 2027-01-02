import { seeNote } from "./actors";
import { findDevice, isOffline, named, namedDevice } from "./chaosState";
import { editNote } from "./editNote";
import type { OperationHandlers } from "./operationHandler";
import {
  corruptAndRepairUpdate,
  dropRealtimeHubUnder,
  loseEditToRestore,
  verifyWorldState,
  wipeSessions,
} from "./recoverableFaults";
import { rotateDocumentSyncCursorHmacKey } from "./serverFaults";

/** Faults that every device must get over, and the look at whether they did. */
export const faultHandlers: OperationHandlers<
  | "corruptNewestUpdate"
  | "dropRealtimeHub"
  | "restoreLostEdit"
  | "rotateCursorKey"
  | "verify"
  | "wipeKeyValueStore"
> = {
  corruptNewestUpdate: {
    canApply: ({ documents }, { document }) => documents.has(document),
    run: (state, { document }) =>
      corruptAndRepairUpdate(state, named(state.documents, document)),
  },
  dropRealtimeHub: {
    canApply(state, { device: label }) {
      const device = findDevice(state, label)?.device;
      return device !== undefined && !isOffline(device);
    },
    run(state, operation) {
      const { device, user } = namedDevice(state, operation.device);
      return dropRealtimeHubUnder(device, named(state.rootIds, user.name));
    },
  },
  restoreLostEdit: {
    canApply: ({ documents }, { document }) => documents.has(document),
    async run(state, { document, lostLine, resentLine }) {
      const note = named(state.documents, document);
      // Somebody else may have made the note.
      await seeNote(state.world, state.alice, note);
      const edit = (line: string) =>
        editNote(state.world, state.alice, note, line);
      return loseEditToRestore(state, note, {
        lose: () => edit(lostLine),
        resend: () => edit(resentLine),
      });
    },
  },
  rotateCursorKey: {
    canApply: () => true,
    async run({ cleanups }) {
      cleanups.push(rotateDocumentSyncCursorHmacKey());
    },
  },
  verify: { canApply: () => true, run: verifyWorldState },
  wipeKeyValueStore: { canApply: () => true, run: wipeSessions },
};
