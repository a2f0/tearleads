import {
  DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS,
  DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
  type DocumentCalendarProjection,
  type DocumentCalendarProjectionInput,
  type DocumentFieldValidationIssue,
  type DocumentProjection,
  type DocumentProjectorInput,
  type DocumentRowSummary,
  type DocumentSearchProjection,
  type DocumentSearchProjectionInput,
  isDocumentCalendarRecurrence,
  isValidIsoCalendarDate,
  joinDocumentSearchParts,
  readStringDocumentField,
  type StoredDocumentKind,
} from "@tearleads/client-sdk";
import { ListChecksIcon } from "../../components/icons/themedIcons";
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
  {
    key: "description",
    label: "Description",
    placeholder: "Optional context or shared notes",
  },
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

function extractTodoListCalendarItems(
  input: DocumentCalendarProjectionInput,
): DocumentCalendarProjection {
  const items = [];
  for (const row of input.rows ?? []) {
    const completedAt = (row.fields[TODO_ITEM_FIELDS.completedAt] ?? "").trim();
    const dueDate = (row.fields[TODO_ITEM_FIELDS.dueDate] ?? "").trim();
    if (completedAt.length > 0 || !isValidIsoCalendarDate(dueDate)) {
      continue;
    }
    const text = (row.fields[TODO_ITEM_FIELDS.text] ?? "").trim();
    const rawRepeat = (row.fields[TODO_ITEM_FIELDS.repeat] ?? "").trim();
    const repeat = isDocumentCalendarRecurrence(rawRepeat) ? rawRepeat : "";
    items.push({
      allDay: true,
      category: "todo_due" as const,
      itemKey: `todo:${row.id}`,
      notes: row.fields[TODO_ITEM_FIELDS.notes] ?? "",
      repeat,
      repeatInterval: 1,
      rowId: row.id,
      startDate: dueDate,
      title: text.length > 0 ? text : "Untitled task",
    });
  }
  return { items };
}

export const todoListDocumentProjectorDefinition = {
  createIcon: ListChecksIcon,
  createLabel: "To-Do List",
  extractCalendarItems: extractTodoListCalendarItems,
  extractSearchText: extractTodoListSearchText,
  kind: TODO_LIST_DOCUMENT_KIND,
  label: "to-do list",
  project: projectTodoList,
  untitledTitle,
} satisfies AppDocumentProjectorDefinition;
