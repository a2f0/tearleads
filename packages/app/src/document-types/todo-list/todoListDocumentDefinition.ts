import { ListChecksIcon } from "@phosphor-icons/react/dist/csr/ListChecks";
import {
  DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS,
  DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
  type DocumentFieldValidationIssue,
  type DocumentProjection,
  type DocumentProjectorInput,
  type DocumentRowSummary,
  type DocumentSearchProjection,
  type DocumentSearchProjectionInput,
  joinDocumentSearchParts,
  readStringDocumentField,
  type StoredDocumentKind,
} from "@tearleads/client-sdk";
import {
  addDateOnlyFormatIssue,
  addFormatIssue,
} from "../shared/documentFieldUtils";
import type { AppDocumentProjectorDefinition } from "../types";
import { isTodoPriority, TODO_ITEM_FIELDS } from "./todoItemFields";
import { isValidOrderKey } from "./todoOrder";
import { isTodoRepeat } from "./todoRecurrence";

export const TODO_LIST_DOCUMENT_KIND = "todo_list" satisfies StoredDocumentKind;

// The list's own fields; its items are the document's rows.
export const TODO_LIST_FIELDS = [
  { key: "listName", label: "List Name", placeholder: "Weekend errands" },
  { key: "description", label: "Description" },
] as const;

type TodoListFieldKey = (typeof TODO_LIST_FIELDS)[number]["key"];
export type TodoListDocumentFields = Record<TodoListFieldKey, string>;

const untitledTitle = "Untitled to-do list";

function readTodoListFields(
  source: Readonly<Record<string, unknown>>,
  issues: DocumentFieldValidationIssue[],
): TodoListDocumentFields {
  return {
    description: readStringDocumentField(source, "description", issues),
    listName: readStringDocumentField(source, "listName", issues),
  };
}

export function readTodoListFieldValues(
  source: Readonly<Record<string, unknown>>,
): TodoListDocumentFields {
  return readTodoListFields(source, []);
}

function addItemIssues(
  rows: ReadonlyArray<DocumentRowSummary> | undefined,
  issues: DocumentFieldValidationIssue[],
): void {
  (rows ?? []).forEach((row, index) => {
    const cell = (field: string) => row.fields[field] ?? "";
    const at = (field: string) => `rows[${index}].${field}`;
    addDateOnlyFormatIssue(
      issues,
      at(TODO_ITEM_FIELDS.dueDate),
      cell(TODO_ITEM_FIELDS.dueDate),
    );
    const priority = cell(TODO_ITEM_FIELDS.priority);
    if (!isTodoPriority(priority)) {
      addFormatIssue(
        issues,
        at(TODO_ITEM_FIELDS.priority),
        priority,
        "Expected a priority of low, medium, or high.",
      );
    }
    const repeat = cell(TODO_ITEM_FIELDS.repeat);
    if (!isTodoRepeat(repeat)) {
      addFormatIssue(
        issues,
        at(TODO_ITEM_FIELDS.repeat),
        repeat,
        "Expected a repeat of daily, weekdays, weekly, monthly, or yearly.",
      );
    }
    const order = cell(TODO_ITEM_FIELDS.order);
    if (!isValidOrderKey(order)) {
      addFormatIssue(
        issues,
        at(TODO_ITEM_FIELDS.order),
        order,
        "Expected a base-62 order key.",
      );
    }
  });
}

// The list's name is its title; item counts change with every check-off, so
// they stay out of a title that every listing and search result shows.
function projectTodoList(input: DocumentProjectorInput): DocumentProjection {
  const issues: DocumentFieldValidationIssue[] = [];
  const fields = readTodoListFields(input.structuredFields, issues);
  addItemIssues(input.rows, issues);
  const name = fields.listName.trim();
  return {
    fieldValidationIssues: issues,
    structuredFields: fields,
    title: name.length > 0 ? name : untitledTitle,
  };
}

function extractTodoListSearchText(
  input: DocumentSearchProjectionInput,
): DocumentSearchProjection {
  const fields = readTodoListFields(input.structuredFields, []);
  const itemText = (input.rows ?? []).flatMap((row) => [
    row.fields[TODO_ITEM_FIELDS.text] ?? "",
    row.fields[TODO_ITEM_FIELDS.notes] ?? "",
  ]);
  return {
    attachmentText: joinDocumentSearchParts(
      input.attachments.map((attachment) => attachment.name),
      DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS,
    ),
    bodyText: "",
    structuredText: joinDocumentSearchParts(
      [fields.listName, fields.description, ...itemText],
      DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
    ),
    title: input.title,
  };
}

export const todoListDocumentProjectorDefinition = {
  createIcon: ListChecksIcon,
  createLabel: "To-Do List",
  extractSearchText: extractTodoListSearchText,
  kind: TODO_LIST_DOCUMENT_KIND,
  label: "to-do list",
  project: projectTodoList,
  untitledTitle,
} satisfies AppDocumentProjectorDefinition;
