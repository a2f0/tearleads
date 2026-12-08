import {
  TODO_ITEM_FIELDS,
  TODO_PRIORITY_OPTIONS,
} from "@tearleads/app-domain/document-types/todo-list/todoItemFields";
import {
  addTodoDays,
  TODO_REPEAT_OPTIONS,
} from "@tearleads/app-domain/document-types/todo-list/todoRecurrence";
import { type KeyboardEvent, type ReactNode, useId } from "react";
import { TrashIcon } from "../../components/icons/themedIcons";
import { MiniAppSelectMenu } from "../../components/mini-app/controls/MiniAppSelectMenu";
import type { MiniAppSelectMenuOption } from "../../components/mini-app/controls/MiniAppSelectMenuState";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppInput,
  MiniAppTextarea,
} from "../../components/mini-app/MiniAppLayout";
import { TodoQuickAdd } from "./TodoQuickAdd";
import type { TodoAssigneeRoster } from "./todoAssignees";
import { todoRepeatPatch } from "./todoItemActions";
import type { TodoItem } from "./todoItems";

export interface TodoItemEditorProps {
  readonly assignees: TodoAssigneeRoster;
  /** The id the item's open button points at with `aria-controls`. */
  readonly editorId?: string | undefined;
  readonly isSubtask: boolean;
  readonly item: TodoItem;
  readonly onAddSubtask: (text: string) => Promise<boolean>;
  readonly onChange: (patch: Readonly<Record<string, string>>) => void;
  readonly onClose: () => void;
  readonly onDelete: () => void;
  readonly onSetParent: (parentId: string) => void;
  readonly parentCandidates: ReadonlyArray<TodoItem>;
  readonly parentId: string;
  readonly today: string;
}

const PRIORITY_MENU_OPTIONS: ReadonlyArray<MiniAppSelectMenuOption> =
  TODO_PRIORITY_OPTIONS.map((option) => ({
    id: option.value,
    label: option.label,
  }));

const REPEAT_MENU_OPTIONS: ReadonlyArray<MiniAppSelectMenuOption> =
  TODO_REPEAT_OPTIONS.map((option) => ({
    id: option.value,
    label: option.label,
  }));

function EditorField(params: {
  children: ReactNode;
  inputId: string;
  label: string;
  wide?: boolean | undefined;
}) {
  return (
    <div
      className={
        params.wide
          ? "todo-editor-field todo-editor-field--wide"
          : "todo-editor-field"
      }
    >
      <label className="todo-editor-label" htmlFor={params.inputId}>
        {params.label}
      </label>
      {params.children}
    </div>
  );
}

function DueDateField(params: {
  dueDate: string;
  inputId: string;
  onChange: (dueDate: string) => void;
  today: string;
}) {
  const { dueDate, inputId, onChange, today } = params;
  const presets = [
    { date: today, label: "Today" },
    { date: addTodoDays(today, 1), label: "Tomorrow" },
    { date: addTodoDays(today, 7), label: "Next week" },
  ];
  return (
    <EditorField inputId={inputId} label="Due Date" wide>
      <div className="todo-date-control">
        <MiniAppInput
          id={inputId}
          className="todo-date-input"
          onChange={(event) => onChange(event.target.value)}
          type="date"
          value={dueDate}
        />
        <fieldset aria-label="Due date shortcuts" className="todo-date-presets">
          {presets.map((preset) => (
            <MiniAppButton
              key={preset.label}
              aria-pressed={dueDate === preset.date}
              className="todo-date-preset"
              onClick={() =>
                onChange(dueDate === preset.date ? "" : preset.date)
              }
              type="button"
              variant="ghost"
            >
              {preset.label}
            </MiniAppButton>
          ))}
          {dueDate.length > 0 ? (
            <MiniAppButton
              className="todo-date-preset"
              onClick={() => onChange("")}
              type="button"
              variant="ghost"
            >
              Clear
            </MiniAppButton>
          ) : null}
        </fieldset>
      </div>
    </EditorField>
  );
}

function buildAssigneeOptions(
  assignees: TodoAssigneeRoster,
  value: string,
): MiniAppSelectMenuOption[] {
  const offered = assignees.options.some((option) => option.userId === value);
  return [
    { id: "", label: "Unassigned" },
    ...assignees.options.map((option) => ({
      id: option.userId,
      label: option.label,
    })),
    ...(value !== "" && !offered
      ? [{ id: value, label: assignees.labelFor(value) }]
      : []),
  ];
}

function buildParentOptions(
  candidates: ReadonlyArray<TodoItem>,
): MiniAppSelectMenuOption[] {
  return [
    { id: "", label: "None (top level)" },
    ...candidates.map((candidate) => ({
      id: candidate.id,
      label: candidate.text || "Untitled item",
    })),
  ];
}

function TodoEditorSelectFields(params: {
  assignees: TodoAssigneeRoster;
  fieldId: (field: string) => string;
  isSubtask: boolean;
  item: TodoItem;
  onChange: (patch: Readonly<Record<string, string>>) => void;
  onSetParent: (parentId: string) => void;
  parentCandidates: ReadonlyArray<TodoItem>;
  parentId: string;
}) {
  const { assignees, fieldId, item, onChange } = params;
  // Signed out without an existing assignee there is nobody to assign or clear;
  // hiding the field keeps offline personal lists free of dead team controls.
  const showAssignee = assignees.options.length > 0 || item.assignee !== "";
  // An item that already owns subtasks or has no open peers cannot be nested.
  const showParent = params.isSubtask || params.parentCandidates.length > 0;
  return (
    <>
      <EditorField inputId={fieldId("priority")} label="Priority">
        <MiniAppSelectMenu
          ariaLabel="Priority"
          id={fieldId("priority")}
          onChange={(value) => onChange({ [TODO_ITEM_FIELDS.priority]: value })}
          options={PRIORITY_MENU_OPTIONS}
          portaled
          value={item.priority}
        />
      </EditorField>
      <EditorField inputId={fieldId("repeat")} label="Repeat">
        <MiniAppSelectMenu
          ariaLabel="Repeat"
          id={fieldId("repeat")}
          onChange={(value) => onChange(todoRepeatPatch(item, value))}
          options={REPEAT_MENU_OPTIONS}
          portaled
          value={item.repeat}
        />
      </EditorField>
      {showAssignee ? (
        <EditorField inputId={fieldId("assignee")} label="Assignee">
          <MiniAppSelectMenu
            ariaLabel="Assignee"
            id={fieldId("assignee")}
            onChange={(value) =>
              onChange({ [TODO_ITEM_FIELDS.assignee]: value })
            }
            options={buildAssigneeOptions(assignees, item.assignee)}
            portaled
            searchable={assignees.options.length > 6}
            searchPlaceholder="Filter people…"
            value={item.assignee}
          />
        </EditorField>
      ) : null}
      {showParent ? (
        <EditorField inputId={fieldId("parent")} label="Subtask Of">
          <MiniAppSelectMenu
            ariaLabel="Subtask Of"
            id={fieldId("parent")}
            onChange={params.onSetParent}
            options={buildParentOptions(params.parentCandidates)}
            portaled
            searchable={params.parentCandidates.length > 6}
            searchPlaceholder="Filter items…"
            value={params.parentId}
          />
        </EditorField>
      ) : null}
    </>
  );
}

/** The detail editor an item opens into. Every change writes through. */
export function TodoItemEditor(props: TodoItemEditorProps) {
  const { item, onChange } = props;
  const id = useId();
  const fieldId = (field: string) => `${id}-${field}`;

  const handleEditorKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      props.onClose();
    }
  };

  const handleTitleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (
      event.key === "Enter" &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      event.preventDefault();
      props.onClose();
    }
  };

  return (
    <section
      aria-label={`Edit ${item.text || "item"}`}
      className="todo-editor"
      id={props.editorId}
      onKeyDown={handleEditorKeyDown}
    >
      <div className="todo-editor-fields">
        <EditorField inputId={fieldId("text")} label="Item" wide>
          <MiniAppInput
            id={fieldId("text")}
            autoComplete="off"
            onChange={(event) =>
              onChange({ [TODO_ITEM_FIELDS.text]: event.target.value })
            }
            onKeyDown={handleTitleKeyDown}
            placeholder="Item title"
            value={item.text}
          />
        </EditorField>
        <DueDateField
          dueDate={item.dueDate}
          inputId={fieldId("due")}
          onChange={(value) => onChange({ [TODO_ITEM_FIELDS.dueDate]: value })}
          today={props.today}
        />
        <TodoEditorSelectFields
          assignees={props.assignees}
          fieldId={fieldId}
          isSubtask={props.isSubtask}
          item={item}
          onChange={onChange}
          onSetParent={props.onSetParent}
          parentCandidates={props.parentCandidates}
          parentId={props.parentId}
        />
        <EditorField inputId={fieldId("notes")} label="Notes" wide>
          <MiniAppTextarea
            id={fieldId("notes")}
            onChange={(event) =>
              onChange({ [TODO_ITEM_FIELDS.notes]: event.target.value })
            }
            placeholder="Details, links, or steps…"
            rows={3}
            value={item.notes}
          />
        </EditorField>
      </div>
      {props.isSubtask || item.completed ? null : (
        <div className="todo-editor-field todo-editor-field--wide">
          <span className="todo-editor-label">Subtasks</span>
          <TodoQuickAdd
            disabled={false}
            label={`New subtask of ${item.text || "this item"}`}
            submitLabel={`Add subtask to ${item.text || "this item"}`}
            onAdd={props.onAddSubtask}
            placeholder="Add a subtask…"
          />
        </div>
      )}
      <MiniAppActions className="todo-editor-actions">
        <MiniAppButton
          className="todo-editor-delete"
          onClick={props.onDelete}
          type="button"
          variant="danger"
          withIcon
        >
          <TrashIcon aria-hidden size={16} />
          Delete
        </MiniAppButton>
        <MiniAppButton onClick={props.onClose} type="button">
          Done
        </MiniAppButton>
      </MiniAppActions>
    </section>
  );
}
