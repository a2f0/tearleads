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
        const [place, ...others] = placesOf(state, document);
        return (
          others.length === 0 &&
          [...state.folders].some(
            ([name, { id }]) =>
              id === place && mayUse(state, actor, name, "admin"),
          )
        );
      },
      async run(state, operation) {
        const actor = namedUser(state, operation.actor);
        const note = named(state.documents, operation.document);
        const [place] = placesOf(state, operation.document);
        for (const folder of state.folders.values()) {
          if (folder.id === place) await seeFolder(state.world, actor, folder);
        }
        await seeNote(state.world, actor, note);
        await purgeDocument(state.world, actor, note);
        forgetPurged(state);
      },
    },
    purgeFolder: {
      canApply: (state, { actor, folder }) =>
        mayUse(state, actor, folder, "admin"),
      async run(state, operation) {
        const actor = namedUser(state, operation.actor);
        const inside = foldersIn(state, operation.folder).map((name) =>
          named(state.folders, name),
        );
        // A device deletes what it shows in the folder, and nothing else.
        for (const folder of inside) {
          await seeFolder(state.world, actor, folder);
        }
        const ids = inside.map(({ id }) => id);
        for (const [name, note] of state.documents) {
          if (placesOf(state, name).some((id) => ids.includes(id))) {
            await seeNote(state.world, actor, note);
          }
        }
        const folder = named(state.folders, operation.folder);
        await purgeFolder(state.world, actor, folder);
        forgetPurged(state);
      },
    },
  };
