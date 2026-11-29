import type {
  ContainerItemSort,
  ContainerItemSortKey,
} from "@tearleads/client-sdk";

export type SharedItemColumnId =
  | "actions"
  | "name"
  | "summary"
  | "type"
  | "created"
  | "modified"
  | "sync";

// Wide-layout column order. Name always leads; Sync is intentionally the
// far-right column, and the two date columns sit adjacent. Keep this in sync
// with the cell renderers in sharedItemTableColumns.tsx.
const WIDE_COLUMN_ORDER: ReadonlyArray<SharedItemColumnId> = [
  "name",
  "type",
  "created",
  "modified",
  "sync",
];

// A folded list — a phone, or any pane too narrow for the columns — puts the
// data columns into a single two-line summary column so the name gets the full
// width instead of competing with a date: line one is the name and line two is
// the muted type. A larger leading glyph spans both lines.
const COMPACT_COLUMN_ORDER: ReadonlyArray<SharedItemColumnId> = ["summary"];

// Columns the user can show/hide. Name is structural and always visible.
export const TOGGLEABLE_SHARED_ITEM_COLUMN_IDS: ReadonlyArray<SharedItemColumnId> =
  ["type", "created", "modified", "sync"];

// Date Created and Sync are hidden until the user opts in.
export const DEFAULT_HIDDEN_SHARED_ITEM_COLUMNS: ReadonlyArray<SharedItemColumnId> =
  ["created", "sync"];

export function getVisibleSharedItemColumnIds(params: {
  compact: boolean;
  hiddenColumns: ReadonlySet<SharedItemColumnId>;
}): ReadonlyArray<SharedItemColumnId> {
  const { compact, hiddenColumns } = params;
  const columnIds = compact
    ? COMPACT_COLUMN_ORDER
    : WIDE_COLUMN_ORDER.filter((id) => id === "name" || !hiddenColumns.has(id));
  return [...columnIds, "actions"];
}

export function getNextSharedItemSort(
  currentSort: ContainerItemSort,
  key: ContainerItemSortKey,
): ContainerItemSort {
  if (currentSort.key === key) {
    return {
      direction: currentSort.direction === "asc" ? "desc" : "asc",
      key,
    };
  }

  return {
    direction: key === "name" || key === "type" ? "asc" : "desc",
    key,
  };
}
