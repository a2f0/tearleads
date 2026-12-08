import {
  type LoadedFolderTree,
  loadFolderTree as loadSharedFolderTree,
  uniqueFolderName,
} from "@tearleads/app-domain/seed";
import type { ContainerNode } from "@tearleads/client-sdk";
import { printable } from "./printable";
import type { CliSession } from "./session";

export type { LoadedFolderTree };
export { uniqueFolderName };

export function loadFolderTree(
  session: CliSession,
  options: {
    readonly organizationId?: string | undefined;
    readonly timeoutMs?: number;
  } = {},
): Promise<LoadedFolderTree> {
  return loadSharedFolderTree(session, options);
}

function compareNames(left: ContainerNode, right: ContainerNode): number {
  if (left.name === right.name) return 0;
  return left.name < right.name ? -1 : 1;
}

function folderLabel(node: ContainerNode): string {
  const name = node.metadataReady === false ? "(name not synced)" : node.name;
  const slot = node.systemSlot ? " [system]" : "";
  return printable(`${name || "(unnamed)"}${slot}  ${node.id}`);
}

/** Renders one organization's folders as an indented tree, by name. */
export function formatFolderTree(
  nodes: readonly ContainerNode[],
  organizationId: string,
): string[] {
  const inOrganization = nodes.filter(
    (node) => node.organizationId === organizationId,
  );
  const ids = new Set(inOrganization.map((node) => node.id));
  const children = new Map<string | null, ContainerNode[]>();
  for (const node of inOrganization) {
    // A folder whose parent this user cannot see is listed at the top level.
    const parentId =
      node.parentId !== null && ids.has(node.parentId) ? node.parentId : null;
    children.set(parentId, [...(children.get(parentId) ?? []), node]);
  }

  const lines: string[] = [];
  const visit = (parentId: string | null, depth: number) => {
    for (const node of [...(children.get(parentId) ?? [])].sort(compareNames)) {
      lines.push(`${"  ".repeat(depth)}${folderLabel(node)}`);
      visit(node.id, depth + 1);
    }
  };
  visit(null, 0);
  return lines;
}
