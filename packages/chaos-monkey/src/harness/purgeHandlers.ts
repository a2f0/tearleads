import {
  purgeDocument,
  purgeFolder,
} from "@tearleads/bob-and-alice/harness/purges";
import { mayUse, seeFolder, seeNote } from "./actors";
import { type ChaosState, named, namedUser, placesOf } from "./chaosState";
import type { OperationHandlers } from "./operationHandler";

/** The names of the folders that `folder` contains at any depth, and its own. */
export function foldersIn(
  { folders, world }: ChaosState,
  folder: string,
): readonly string[] {
  const top = folders.get(folder);
  if (!top) return [];
  return [...folders].flatMap(([name, { id }]) =>
    world.model.containerPath(id).includes(top.id) ? [name] : [],
  );
}

/** The names of the folders that `document` is in. */
function namedPlacesOf(state: ChaosState, document: string): readonly string[] {
  const places = placesOf(state, document);
  return [...state.folders].flatMap(([name, { id }]) =>
    places.includes(id) ? [name] : [],
  );
}

/** Takes what the model does not have any more out of the run. */
function forgetPurged(state: ChaosState): void {
  const { directGrants, documents, folders, groupGrants, purged } = state;
  const { model } = state.world;
  for (const [name, note] of documents) {
    if (model.purgedFor(note.documentId) === null) continue;
    documents.delete(name);
    purged.documents.set(name, note);
  }
  for (const [name, folder] of folders) {
    if (model.hasContainer(folder.id)) continue;
    folders.delete(name);
    purged.folders.set(name, folder);
    for (const grants of [directGrants, groupGrants]) {
      for (const grant of grants) {
        if (grant.startsWith(`${name}:`)) grants.delete(grant);
      }
    }
  }
}

/** What an admin deletes for good. */
export const purgeHandlers: OperationHandlers<"purgeDocument" | "purgeFolder"> =
  {
    purgeDocument: {
      canApply(state, { actor, document }) {
        // Whoever purges a note takes it out of every other folder first.
        const [place, ...others] = namedPlacesOf(state, document);
        return (
          place !== undefined &&
          others.length === 0 &&
          mayUse(state, actor, place, "admin")
        );
      },
      async run(state, operation) {
        const actor = namedUser(state, operation.actor);
        const note = named(state.documents, operation.document);
        for (const place of namedPlacesOf(state, operation.document)) {
          await seeFolder(state.world, actor, named(state.folders, place));
        }
        await seeNote(state.world, actor, note);
        await purgeDocument(state.world, actor, note);
        forgetPurged(state);
      },
    },
    purgeFolder: {
      canApply(state, { actor, folder }) {
        if (!mayUse(state, actor, folder, "admin")) return false;
        const inside = foldersIn(state, folder);
        // Whoever takes a note out of a folder may write to it in another one.
        return [...state.documents.keys()].every((document) => {
          const places = namedPlacesOf(state, document);
          const others = places.filter((name) => !inside.includes(name));
          return (
            others.length === 0 ||
            others.length === places.length ||
            others.some((name) => mayUse(state, actor, name, "write"))
          );
        });
      },
      async run(state, operation) {
        const actor = namedUser(state, operation.actor);
        const inside = foldersIn(state, operation.folder).map((name) =>
          named(state.folders, name),
        );
        // A device deletes only what it shows in the folder.
        for (const folder of inside) {
          await seeFolder(state.world, actor, folder);
        }
        const folder = named(state.folders, operation.folder);
        const ids = inside.map(({ id }) => id);
        for (const [name, note] of state.documents) {
          const places = placesOf(state, name);
          if (!places.some((id) => ids.includes(id))) continue;
          await seeNote(state.world, actor, note);
          if (places.every((id) => ids.includes(id))) continue;
          // It stays in another one, where the device has to know its access.
          for (const place of namedPlacesOf(state, name)) {
            if (!mayUse(state, actor.name, place, "write")) continue;
            await seeFolder(state.world, actor, named(state.folders, place));
          }
        }
        await purgeFolder(state.world, actor, folder);
        forgetPurged(state);
      },
    },
  };
