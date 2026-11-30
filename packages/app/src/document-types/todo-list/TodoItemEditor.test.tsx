import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { TodoItemEditor, type TodoItemEditorProps } from "./TodoItemEditor";
import { deriveTodoAssigneeRoster } from "./todoAssignees";
import { todoDirectoryUser } from "./todoAssignees.testUtils";
import { todoModel, todoRow } from "./todoRows.testUtils";

afterEach(() => cleanup());

const ME = "00000000-0000-4000-8000-00000000000a";
const ADA = "00000000-0000-4000-8000-00000000000b";
const LEFT = "00000000-0000-4000-8000-00000000000e";
const TODAY = "2026-11-30";

function renderEditor(options?: {
  assignee?: string | undefined;
  dueDate?: string | undefined;
  isSubtask?: boolean | undefined;
  parentCandidates?: TodoItemEditorProps["parentCandidates"] | undefined;
  signedIn?: boolean | undefined;
}) {
  const assignee = options?.assignee ?? "";
  const dueDate = options?.dueDate ?? "";
  const signedIn = options?.signedIn ?? true;
  const model = todoModel([
    todoRow("item", { assignee, dueDate, order: "V", text: "Call plumber" }),
  ]);
  const item = model.itemsById.get("item");
  if (!item) throw new Error("expected the item");
  const onChange = mock((_patch: Readonly<Record<string, string>>) => {});
  const onClose = mock(() => {});
  const props: TodoItemEditorProps = {
    assignees: deriveTodoAssigneeRoster({
      currentUserId: signedIn ? ME : null,
      directory: signedIn
        ? {
            currentUser: { isOrgAdmin: true },
            organizationId: "org",
            profileDocumentId: null,
            users: [todoDirectoryUser(ME), todoDirectoryUser(ADA)],
          }
        : null,
      displayNames: new Map([[ADA, "Ada Lovelace"]]),
    }),
    isSubtask: options?.isSubtask ?? false,
    item,
    onAddSubtask: () => Promise.resolve(true),
    onChange,
    onClose,
    onDelete: () => undefined,
    onSetParent: () => undefined,
    parentCandidates: options?.parentCandidates ?? [],
    parentId: "",
    today: TODAY,
  };
  const view = render(<TodoItemEditor {...props} />);
  return { onChange, onClose, view };
}

test("the assignee combobox offers the roster and writes the chosen user id", () => {
  const { onChange, view } = renderEditor();
  const trigger = view.getByRole("combobox", { name: "Assignee" });
  fireEvent.click(trigger);
  const listbox = within(view.baseElement).getByRole("listbox");
  expect(
    within(listbox)
      .getAllByRole("option")
      .map((option) => option.textContent),
  ).toEqual(["Unassigned", "You", "Ada Lovelace"]);
  fireEvent.click(
    within(listbox).getByRole("option", { name: "Ada Lovelace" }),
  );
  expect(onChange).toHaveBeenCalledWith({ assignee: ADA });
});

test("an assignee who left the roster stays selected, marked, and clearable", () => {
  const { onChange, view } = renderEditor({ assignee: LEFT });
  const trigger = view.getByRole("combobox", { name: "Assignee" });
  expect(trigger.textContent).toContain("00000000… (not on roster)");
  fireEvent.click(trigger);
  const listbox = within(view.baseElement).getByRole("listbox");
  fireEvent.click(within(listbox).getByRole("option", { name: "Unassigned" }));
  expect(onChange).toHaveBeenCalledWith({ assignee: "" });
});

test("signed-out lists hide dead team and nesting controls unless clearing a stored value", () => {
  const offline = renderEditor({ signedIn: false });
  expect(offline.view.queryByRole("combobox", { name: "Assignee" })).toBeNull();
  expect(
    offline.view.queryByRole("combobox", { name: "Subtask Of" }),
  ).toBeNull();
  cleanup();

  const withStoredAssignee = renderEditor({ assignee: ADA, signedIn: false });
  expect(
    withStoredAssignee.view.getByRole("combobox", { name: "Assignee" }),
  ).toBeTruthy();
});

test("due date shortcuts set Today, Tomorrow, Next week, and Clear", () => {
  const { onChange, view } = renderEditor({ dueDate: TODAY });
  const todayBtn = view.getByRole("button", { name: "Today" });
  expect(todayBtn.getAttribute("aria-pressed")).toBe("true");
  // Clicking an active preset toggles it off.
  fireEvent.click(todayBtn);
  expect(onChange).toHaveBeenCalledWith({ dueDate: "" });

  fireEvent.click(view.getByRole("button", { name: "Tomorrow" }));
  expect(onChange).toHaveBeenCalledWith({ dueDate: "2026-12-01" });

  fireEvent.click(view.getByRole("button", { name: "Next week" }));
  expect(onChange).toHaveBeenCalledWith({ dueDate: "2026-12-07" });

  fireEvent.click(view.getByRole("button", { name: "Clear" }));
  expect(onChange).toHaveBeenCalledWith({ dueDate: "" });
});

test("Enter on the item title or Escape in the editor closes it, while Escape on an open menu only closes the menu", () => {
  const { onClose, view } = renderEditor();
  const priorityTrigger = view.getByRole("combobox", { name: "Priority" });
  fireEvent.click(priorityTrigger);
  expect(within(view.baseElement).getByRole("listbox")).toBeTruthy();

  fireEvent.keyDown(priorityTrigger, { key: "Escape" });
  expect(within(view.baseElement).queryByRole("listbox")).toBeNull();
  expect(onClose).not.toHaveBeenCalled();

  fireEvent.keyDown(priorityTrigger, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);

  const itemInput = view.getByLabelText("Item");
  // IME composition confirmation Enter must not close the editor mid-typing.
  fireEvent.keyDown(itemInput, { isComposing: true, key: "Enter" });
  fireEvent.keyDown(itemInput, { key: "Enter", keyCode: 229 });
  expect(onClose).toHaveBeenCalledTimes(1);

  fireEvent.keyDown(itemInput, { key: "Enter" });
  expect(onClose).toHaveBeenCalledTimes(2);
});
