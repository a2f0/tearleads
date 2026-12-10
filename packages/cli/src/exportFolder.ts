import type { ContainerNode } from "@tearleads/client-sdk";

const NAMES_PENDING =
  "Some folder names have not reached this device yet; run the export again.";

/** A path in an export, `/`-separated, from its parent's and its name. */
export function childPath(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

/** The personal organization's folders and its root, as an export sees them. */
interface ExportFolders {
  readonly folders: readonly ContainerNode[];
  readonly rootId: string;
}

/**
 * The folder `--name` picks: any folder with that ID, else the one directly
 * under the root with that name, as a restore names it. Neither the root nor
 * a system folder such as Trash is a matrix-secrets folder.
 * `apiLabel` names the target in the error for a name that matches nothing.
 */
export function selectExportFolder(
  { folders, rootId }: ExportFolders,
  selector: string,
  apiLabel: string,
): ContainerNode {
  const byId = folders.find((node) => node.id === selector);
  if (byId) {
    if (byId.id === rootId || byId.systemSlot) {
      throw new Error(
        `${selector} is your root or a system folder; pass a folder you made, such as the one a restore made.`,
      );
    }
    return byId;
  }
  const underRoot = folders.filter(
    (node) => node.parentId === rootId && !node.systemSlot,
  );
  // A folder whose metadata has not arrived has a placeholder name.
  const named = underRoot.filter(
    (node) => node.metadataReady !== false && node.name === selector,
  );
  const [only, ...others] = named;
  if (only && others.length === 0) return only;
  if (!only) {
    throw new Error(
      underRoot.some((node) => node.metadataReady === false)
        ? NAMES_PENDING
        : `No folder named "${selector}" under your root on ${apiLabel}; pass --name with the folder's name or ID (tearleads ls lists them).`,
    );
  }
  throw new Error(
    `${named.length} folders under your root are named "${selector}"; pass one's ID with --name: ${named.map((node) => node.id).join(", ")}.`,
  );
}

/**
 * The folder and every folder beneath it, parent first, leaving out system
 * folders. Refuses a tree with a folder whose name has not reached this
 * device, rather than write its placeholder name.
 */
export function exportSubtree(
  folders: readonly ContainerNode[],
  top: ContainerNode,
): ContainerNode[] {
  const subtree = [top];
  for (let index = 0; index < subtree.length; index += 1) {
    const parentId = subtree[index]?.id;
    subtree.push(
      ...folders.filter(
        (node) => node.parentId === parentId && !node.systemSlot,
      ),
    );
  }
  if (subtree.some((node) => node.metadataReady === false)) {
    throw new Error(NAMES_PENDING);
  }
  return subtree;
}
