import type { Folder, User } from "@tearleads/bob-and-alice/harness/world";
import { mayUse, ROOT, seeFolder, seeNote } from "./actors";
import {
  type ChaosState,
  canOpenNote,
  findDevice,
  MAX_DEVICES_PER_USER,
  named,
  namedDevice,
  namedUser,
} from "./chaosState";
import { editNote } from "./editNote";
import { type OperationHandlers, SKIPPED } from "./operationHandler";

/** The folders that `document` is in, or none if the run has no such note. */
function placesOf(
  { documents, world }: ChaosState,
  document: string,
): readonly string[] {
  const note = documents.get(document);
  return note ? world.model.documentContainers(note.documentId) : [];
}

/** Where `moveFolder` puts a folder, if `actor` may put one there. */
function destinationOf(
  state: ChaosState,
  actor: string,
  parent: string,
): Folder | null {
  if (parent === ROOT) {
    return actor === state.alice.name ? state.world.root(state.alice) : null;
  }
  return mayUse(state, actor, parent, "write")
    ? named(state.folders, parent)
    : null;
}

/** The places of `document` besides `except` where `actor` may write. */
function writableElsewhere(
  state: ChaosState,
  actor: string,
  document: string,
  except: string,
): readonly Folder[] {
  const places = placesOf(state, document);
  return [...state.folders].flatMap(([name, folder]) =>
    name !== except &&
    places.includes(folder.id) &&
    mayUse(state, actor, name, "write")
      ? [folder]
      : [],
  );
}

/**
 * Waits until `actor` sees `folder`, and every other one that lets them change the
 * places of `document`: a device refuses what it does not know to be allowed.
 */
async function seeFolders(
  state: ChaosState,
  actor: User,
  { document, folder }: { readonly document: string; readonly folder: string },
): Promise<void> {
  const others = writableElsewhere(state, actor.name, document, folder);
  for (const seen of [named(state.folders, folder), ...others]) {
    await seeFolder(state.world, actor, seen);
  }
}

/** Folders, notes, and the devices that hold them. */
export const noteHandlers: OperationHandlers<
  | "createDocument"
  | "createFolder"
  | "editDocument"
  | "linkDocument"
  | "moveFolder"
  | "newDevice"
  | "restartDevice"
  | "unlinkDocument"
> = {
  createDocument: {
    canApply: (state, { actor, document, folder }) =>
      !state.documents.has(document) && mayUse(state, actor, folder, "write"),
    async run(state, operation) {
      const actor = namedUser(state, operation.actor);
      const folder = named(state.folders, operation.folder);
      await seeFolder(state.world, actor, folder);
      state.documents.set(
        operation.document,
        await state.world.createDocument(actor, folder, operation.line),
      );
    },
  },
  createFolder: {
    canApply: (state, { actor, folder, parent }) =>
      !state.folders.has(folder) && mayUse(state, actor, parent, "write"),
    async run(state, operation) {
      const actor = namedUser(state, operation.actor);
      const parent = named(state.folders, operation.parent);
      await seeFolder(state.world, actor, parent);
      state.folders.set(
        operation.folder,
        await state.world.createFolder(actor, parent, operation.folder),
      );
    },
  },
  editDocument: {
    canApply: (state, { device, document }) =>
      state.documents.has(document) && findDevice(state, device) !== null,
    async run(state, operation) {
      const note = named(state.documents, operation.document);
      const { device, user } = namedDevice(state, operation.device);
      if (!(await canOpenNote(state, user, device, note))) return SKIPPED;
      return editNote(state.world, user, note, operation.line, device);
    },
  },
  linkDocument: {
    canApply: (state, { actor, document, folder }) =>
      mayUse(state, actor, folder, "write") &&
      !placesOf(state, document).includes(named(state.folders, folder).id) &&
      writableElsewhere(state, actor, document, folder).length > 0,
    async run(state, operation) {
      const actor = namedUser(state, operation.actor);
      const folder = named(state.folders, operation.folder);
      const note = named(state.documents, operation.document);
      await seeFolders(state, actor, operation);
      await seeNote(state.world, actor, note);
      await state.world.linkDocument(actor, note, folder);
    },
  },
  moveFolder: {
    canApply(state, operation) {
      const { actor, folder: name } = operation;
      const parent = destinationOf(state, actor, operation.parent);
      if (!parent || !mayUse(state, actor, name, "admin")) return false;
      const folder = named(state.folders, name);
      const { model } = state.world;
      return (
        // Not to where it is, and not into itself.
        model.containerPath(folder.id)[1] !== parent.id &&
        !model.containerPath(parent.id).includes(folder.id)
      );
    },
    async run(state, operation) {
      const actor = namedUser(state, operation.actor);
      const folder = named(state.folders, operation.folder);
      const parent = destinationOf(state, actor.name, operation.parent);
      if (!parent) throw new Error(`The run has no ${operation.parent}`);
      await seeFolder(state.world, actor, folder);
      await seeFolder(state.world, actor, parent);
      await state.world.moveFolder(actor, folder, parent);
    },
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
    canApply: (state, { actor, document, folder }) =>
      mayUse(state, actor, folder, "write") &&
      placesOf(state, document).includes(named(state.folders, folder).id) &&
      // A note keeps at least one place, where the same person may write to it.
      writableElsewhere(state, actor, document, folder).length > 0,
    async run(state, operation) {
      const actor = namedUser(state, operation.actor);
      const folder = named(state.folders, operation.folder);
      const note = named(state.documents, operation.document);
      await seeFolders(state, actor, operation);
      await seeNote(state.world, actor, note);
      await state.world.unlinkDocument(actor, note, folder);
    },
  },
};
