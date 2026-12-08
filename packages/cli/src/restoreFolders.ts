import { waitForFoldersSynced } from "@tearleads/app-domain/seed";
import type { CliSession } from "./session";

/** A node of the restored tree, such as a KeePass group, and its folder. */
export interface RestoredFolder<Source> {
  readonly folderId: string;
  readonly source: Source;
}

/** A failure after the restore folder may exist, naming it for deletion. */
export function partialRestoreError(error: unknown, folderName: string): Error {
  const reason = error instanceof Error ? error.message : String(error);
  return new Error(
    `${reason} Delete the folder "${folderName}" if it was created, then run the command again.`,
    { cause: error },
  );
}

/**
 * Creates the restore folder under the account root, named `folderName`, for
 * the tree's root node, then one child folder per node beneath it, and waits
 * until the API holds every one of them. Documents can only be created in a
 * folder the API already has. Folders are listed parent first.
 */
export async function createRestoreFolders<Source>(
  session: CliSession,
  input: {
    readonly folderName: string;
    readonly root: Source;
    readonly rootId: string;
    /** A node's children, in the order their folders are made. */
    readonly children: (node: Source) => readonly Source[];
    /** A child node's folder name. */
    readonly childName: (node: Source) => string;
  },
): Promise<readonly RestoredFolder<Source>[]> {
  const tree = session.sdk.containerContents.openTree();
  const restored: RestoredFolder<Source>[] = [];
  const create = async (
    parentId: string,
    name: string,
    source: Source,
  ): Promise<void> => {
    const node = await tree.createChild(parentId, name);
    if (!node) throw new Error("Could not create a folder for the restore.");
    restored.push({ folderId: node.id, source });
    for (const child of input.children(source)) {
      await create(node.id, input.childName(child), child);
    }
  };
  await session.tracer.span("create folders", () =>
    create(input.rootId, input.folderName, input.root),
  );
  await session.tracer.span("sync folders", () =>
    waitForFoldersSynced(
      session,
      () => tree.getSnapshot().nodes,
      restored.map(({ folderId }) => folderId),
    ),
  );
  return restored;
}
