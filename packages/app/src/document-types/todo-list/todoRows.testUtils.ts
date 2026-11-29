import type { DocumentRow } from "@tearleads/client-sdk";
import { buildTodoListModel, type TodoSortMode } from "./todoItems";

// Test-only row fixtures: a stored row with the given cells, each cell's
// editor peer defaulting to null (attribution unknown).
export function todoRow(
  id: string,
  fields: Readonly<Record<string, string>>,
  fieldEditors: Readonly<Record<string, string | null>> = {},
): DocumentRow {
  return {
    createdAt: "2026-11-01T00:00:00.000Z",
    createdBy: "",
    createdByPeer: null,
    fieldEditors: {
      ...Object.fromEntries(Object.keys(fields).map((key) => [key, null])),
      ...fieldEditors,
    },
    fields: { ...fields },
    id,
    updatedAt: "2026-11-01T00:00:00.000Z",
    updatedBy: "",
    updatedByPeer: null,
  };
}

const readStoredCell = (_id: string, _field: string, value: string) => value;

export function todoModel(
  rows: ReadonlyArray<DocumentRow>,
  sortMode: TodoSortMode = "manual",
) {
  return buildTodoListModel(rows, readStoredCell, sortMode);
}
