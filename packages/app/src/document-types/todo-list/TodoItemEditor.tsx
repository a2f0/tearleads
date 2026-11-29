import { TrashIcon } from "@phosphor-icons/react/dist/csr/Trash";
import { type ReactNode, useId } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppInput,
  MiniAppSelect,
  MiniAppTextarea,
} from "../../components/mini-app/MiniAppLayout";
import { TodoQuickAdd } from "./TodoQuickAdd";
import type { TodoAssigneeRoster } from "./todoAssignees";
import { todoRepeatPatch } from "./todoItemActions";
import { TODO_ITEM_FIELDS, TODO_PRIORITY_OPTIONS } from "./todoItemFields";
import type { TodoItem } from "./todoItems";
import { TODO_REPEAT_OPTIONS } from "./todoRecurrence";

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
}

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
      <label htmlFor={params.inputId}>{params.label}</label>
      {params.children}
    </div>
  );
}

function AssigneeSelect(params: {
  assignees: TodoAssigneeRoster;
  inputId: string;
  onChange: (userId: string) => void;
  value: string;
}) {
  const { assignees, inputId, onChange, value } = params;
  const offered = assignees.options.some((option) => option.userId === value);
  // Signed out there is no roster and no "you" to assign to; an existing
  // assignee can still be cleared.
  const unavailable = assignees.options.length === 0 && value === "";
  return (
    <MiniAppSelect
      id={inputId}
      disabled={unavailable}
      onChange={(event) => onChange(event.target.value)}
      title={unavailable ? "Sign in to assign items" : undefined}
      value={value}
    >
      <option value="">Unassigned</option>
      {assignees.options.map((option) => (
        <option key={option.userId} value={option.userId}>
          {option.label}
        </option>
      ))}
      {value !== "" && !offered ? (
        <option value={value}>{assignees.labelFor(value)}</option>
      ) : null}
    </MiniAppSelect>
  );
}

/** The detail editor an item opens into. Every change writes through. */
export function TodoItemEditor(props: TodoItemEditorProps) {
  const { assignees, item, onChange } = props;
  const id = useId();
  const fieldId = (field: string) => `${id}-${field}`;
  const write = (field: string) => (value: string) =>
    onChange({ [field]: value });

  return (
    <section
      aria-label={`Edit ${item.text || "item"}`}
      className="todo-editor"
      id={props.editorId}
    >
      <div className="todo-editor-fields">
        <EditorField inputId={fieldId("text")} label="Item" wide>
          <MiniAppInput
            id={fieldId("text")}
            autoComplete="off"
            onChange={(event) =>
              write(TODO_ITEM_FIELDS.text)(event.target.value)
            }
            value={item.text}
          />
        </EditorField>
        <EditorField inputId={fieldId("due")} label="Due Date">
          <MiniAppInput
            id={fieldId("due")}
            onChange={(event) =>
              write(TODO_ITEM_FIELDS.dueDate)(event.target.value)
            }
            type="date"
            value={item.dueDate}
          />
        </EditorField>
        <EditorField inputId={fieldId("priority")} label="Priority">
          <MiniAppSelect
            id={fieldId("priority")}
            onChange={(event) =>
              write(TODO_ITEM_FIELDS.priority)(event.target.value)
            }
            value={item.priority}
          >
            {TODO_PRIORITY_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </MiniAppSelect>
        </EditorField>
        <EditorField inputId={fieldId("repeat")} label="Repeat">
          <MiniAppSelect
            id={fieldId("repeat")}
            onChange={(event) =>
              onChange(todoRepeatPatch(item, event.target.value))
            }
            value={item.repeat}
          >
            {TODO_REPEAT_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </MiniAppSelect>
        </EditorField>
        <EditorField inputId={fieldId("assignee")} label="Assignee">
          <AssigneeSelect
            assignees={assignees}
            inputId={fieldId("assignee")}
            onChange={write(TODO_ITEM_FIELDS.assignee)}
            value={item.assignee}
          />
        </EditorField>
        <EditorField inputId={fieldId("parent")} label="Subtask Of">
          <MiniAppSelect
            id={fieldId("parent")}
            disabled={!props.isSubtask && props.parentCandidates.length === 0}
            onChange={(event) => props.onSetParent(event.target.value)}
            value={props.parentId}
          >
            <option value="">None (top level)</option>
            {props.parentCandidates.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.text || "Untitled item"}
              </option>
            ))}
          </MiniAppSelect>
        </EditorField>
        <EditorField inputId={fieldId("notes")} label="Notes" wide>
          <MiniAppTextarea
            id={fieldId("notes")}
            onChange={(event) =>
              write(TODO_ITEM_FIELDS.notes)(event.target.value)
            }
            rows={3}
            value={item.notes}
          />
        </EditorField>
      </div>
      {props.isSubtask || item.completed ? null : (
        <TodoQuickAdd
          disabled={false}
          label={`New subtask of ${item.text || "this item"}`}
          submitLabel={`Add subtask to ${item.text || "this item"}`}
          onAdd={props.onAddSubtask}
          placeholder="Add a subtask"
        />
      )}
      <MiniAppActions>
        <MiniAppButton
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
