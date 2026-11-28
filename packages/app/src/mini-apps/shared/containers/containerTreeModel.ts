import type { ContainerNode } from "@tearleads/client-sdk";

export interface ContainerTreeEntry {
  children: ContainerTreeEntry[];
  node: ContainerNode;
}

export interface ContainerSelectOption {
  readonly icon: string | null | undefined;
  readonly id: string;
  readonly label: string;
  readonly secondaryLabel?: string | undefined;
}

export function buildContainerTree(
  nodes: ReadonlyArray<ContainerNode>,
): ContainerTreeEntry[] {
  const entriesById = new Map<string, ContainerTreeEntry>();
  for (const node of nodes) {
    entriesById.set(node.id, { children: [], node });
  }

  const roots: ContainerTreeEntry[] = [];
  for (const entry of entriesById.values()) {
    if (entry.node.parentId && entriesById.has(entry.node.parentId)) {
      entriesById.get(entry.node.parentId)?.children.push(entry);
      continue;
    }

    roots.push(entry);
  }

  function sortEntries(entries: ContainerTreeEntry[]) {
    entries.sort((left, right) =>
      left.node.name.localeCompare(right.node.name, undefined, {
        sensitivity: "base",
      }),
    );

    for (const entry of entries) {
      sortEntries(entry.children);
    }
  }

  sortEntries(roots);
  return roots;
}

/**
 * Format a folder's slash-delimited breadcrumb path from root to the folder,
 * guarding against cyclic parent pointers.
 */
export function formatContainerPath(
  nodesById: ReadonlyMap<
    string,
    Pick<ContainerNode, "id" | "name" | "parentId">
  >,
  containerId: string | null | undefined,
): string {
  if (!containerId) {
    return "";
  }
  const parts: string[] = [];
  const visited = new Set<string>();
  let currentId: string | null = containerId;
  while (currentId !== null && !visited.has(currentId)) {
    visited.add(currentId);
    const node = nodesById.get(currentId);
    if (!node) {
      break;
    }
    parts.push(node.name);
    currentId = node.parentId ?? null;
  }
  return parts.reverse().join(" / ");
}

/**
 * Build flat, deterministically ordered folder options for dropdown pickers,
 * attaching a parent breadcrumb as `secondaryLabel` for nested folders.
 */
export function buildSortedContainerSelectOptions(
  nodes: ReadonlyArray<ContainerNode>,
  nodesById?: ReadonlyMap<string, ContainerNode>,
): ReadonlyArray<ContainerSelectOption> {
  const lookup = nodesById ?? new Map(nodes.map((node) => [node.id, node]));
  const options: ContainerSelectOption[] = nodes.map((node) => {
    const parentPath = node.parentId
      ? formatContainerPath(lookup, node.parentId)
      : "";
    return {
      icon: node.icon,
      id: node.id,
      label: node.name,
      ...(parentPath ? { secondaryLabel: parentPath } : {}),
    };
  });

  options.sort((left, right) => {
    const labelOrder = left.label.localeCompare(right.label, undefined, {
      sensitivity: "base",
    });
    if (labelOrder !== 0) {
      return labelOrder;
    }
    const secondaryOrder = (left.secondaryLabel ?? "").localeCompare(
      right.secondaryLabel ?? "",
      undefined,
      { sensitivity: "base" },
    );
    if (secondaryOrder !== 0) {
      return secondaryOrder;
    }
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });

  return options;
}
