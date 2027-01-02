import {
  type ChaosState,
  findDevice,
  MAX_DEVICES_PER_USER,
  named,
  namedDevice,
  namedUser,
} from "./chaosState";
import { editNote } from "./editNote";
import type { OperationHandlers } from "./operationHandler";

/** The folders that `document` is in, or none if the run has no such note. */
function placesOf(
  { documents, world }: ChaosState,
  document: string,
): readonly string[] {
  const note = documents.get(document);
  return note ? world.model.documentContainers(note.documentId) : [];
}

/** Folders, notes, and the devices that hold them. */
export const noteHandlers: OperationHandlers<
  | "createDocument"
  | "createFolder"
  | "editDocument"
  | "linkDocument"
  | "newDevice"
  | "restartDevice"
  | "unlinkDocument"
> = {
  createDocument: {
    canApply: ({ documents, folders }, { document, folder }) =>
      folders.has(folder) && !documents.has(document),
    async run({ alice, documents, folders, world }, operation) {
      const folder = named(folders, operation.folder);
      const note = await world.createDocument(alice, folder, operation.line);
      documents.set(operation.document, note);
    },
  },
  createFolder: {
    canApply: ({ folders }, { folder, parent }) =>
      folders.has(parent) && !folders.has(folder),
    async run({ alice, folders, world }, { folder, parent }) {
      const created = world.createFolder(alice, named(folders, parent), folder);
      folders.set(folder, await created);
    },
  },
  editDocument: {
    canApply: (state, { device, document }) =>
      state.documents.has(document) && findDevice(state, device) !== null,
    async run(state, operation) {
      const { alice, documents, world } = state;
      const note = named(documents, operation.document);
      const { device, user } = namedDevice(state, operation.device);
      const holdsNote =
        world.model.canRead(user.userId, note.documentId) ||
        (await device.sdk.documents.findLocalIdByDocumentId(note.documentId));
      // Nobody can edit a note they never had, so Alice edits it instead.
      if (holdsNote) {
        await editNote(world, user, note, operation.line, device);
      } else {
        await editNote(world, alice, note, operation.line);
      }
    },
  },
  linkDocument: {
    canApply(state, { document, folder }) {
      const target = state.folders.get(folder);
      const places = placesOf(state, document);
      return (
        target !== undefined && places.length > 0 && !places.includes(target.id)
      );
    },
    run: ({ alice, documents, folders, world }, { document, folder }) =>
      world.linkDocument(
        alice,
        named(documents, document),
        named(folders, folder),
      ),
  },
  newDevice: {
    canApply: ({ users }, { user }) =>
      users.some(
        ({ devices, name }) =>
          name === user && devices.length < MAX_DEVICES_PER_USER,
      ),
    run: (state, { user }) => state.world.newDevice(namedUser(state, user)),
  },
  restartDevice: {
    canApply: (state, { device }) => findDevice(state, device) !== null,
    run(state, operation) {
      const { device, user } = namedDevice(state, operation.device);
      return state.world.restartDevice(user, device);
    },
  },
  unlinkDocument: {
    canApply(state, { document, folder }) {
      const target = state.folders.get(folder);
      const places = placesOf(state, document);
      // A note keeps at least one place.
      return (
        target !== undefined && places.length > 1 && places.includes(target.id)
      );
    },
    run: ({ alice, documents, folders, world }, { document, folder }) =>
      world.unlinkDocument(
        alice,
        named(documents, document),
        named(folders, folder),
      ),
  },
};
