import type { StoredDocumentKind } from "@tearleads/client-sdk";
import {
  extractDocumentCalendarWithRust,
  extractDocumentSearchWithRust,
  projectDocumentWithRust,
  readProjectedFieldsWithRust,
} from "../../utils/rustDocumentProjector";
import type { AppDocumentProjectorDefinition } from "../types";

export const TODO_LIST_DOCUMENT_KIND = "todo_list" satisfies StoredDocumentKind;

// The list's own fields; its items are the document's rows.
export const TODO_LIST_FIELDS = [
  { key: "listName", label: "List Name", placeholder: "Weekend errands" },
  {
    key: "description",
    label: "Description",
    placeholder: "Optional context or shared notes",
  },
] as const;

type TodoListFieldKey = (typeof TODO_LIST_FIELDS)[number]["key"];
export type TodoListDocumentFields = Record<TodoListFieldKey, string>;

const untitledTitle = "Untitled to-do list";

export function readTodoListFieldValues(
  source: Readonly<Record<string, unknown>>,
): TodoListDocumentFields {
  return readProjectedFieldsWithRust(
    TODO_LIST_DOCUMENT_KIND,
    source,
    (get) => ({
      description: get("description"),
      listName: get("listName"),
    }),
  ).fields;
}

export const todoListDocumentProjectorDefinition = {
  createLabel: "To-Do List",
  extractCalendarItems: extractDocumentCalendarWithRust,
  extractSearchText: extractDocumentSearchWithRust,
  kind: TODO_LIST_DOCUMENT_KIND,
  label: "to-do list",
  project: projectDocumentWithRust,
  searchAliases: ["todo list", "todos", "lists"],
  untitledTitle,
} satisfies AppDocumentProjectorDefinition;
