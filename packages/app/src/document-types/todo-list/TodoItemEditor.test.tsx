import { afterEach, expect, mock, test } from "bun:test";
import type { OrganizationDirectoryAndGroups } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { TodoItemEditor, type TodoItemEditorProps } from "./TodoItemEditor";
import { deriveTodoAssigneeRoster } from "./todoAssignees";
import { todoModel, todoRow } from "./todoRows.testUtils";

afterEach(() => cleanup());

type DirectoryUsers = OrganizationDirectoryAndGroups["directory"]["users"];

const ME = "00000000-0000-4000-8000-00000000000a";
const ADA = "00000000-0000-4000-8000-00000000000b";
const LEFT = "00000000-0000-4000-8000-00000000000e";

function renderEditor(assignee: string) {
  const model = todoModel([
    todoRow("item", { assignee, order: "V", text: "Call plumber" }),
  ]);
  const item = model.itemsById.get("item");
  if (!item) throw new Error("expected the item");
  const onChange = mock((_patch: Readonly<Record<string, string>>) => {});
  const props: TodoItemEditorProps = {
    assignees: deriveTodoAssigneeRoster({
      currentUserId: ME,
      directory: {
        currentUser: { isOrgAdmin: true },
        organizationId: "org",
        profileDocumentId: null,
        users: [ME, ADA].map((userId) => ({
          leaveRequest: null,
          profileDocumentId: null,
          signingKeyFingerprint: "fp",
          status: "active" as const,
          twoFactorRequired: false,
          updatedAt: "2026-11-01T00:00:00.000Z",
          userId,
        })) as unknown as DirectoryUsers,
      },
      displayNames: new Map([[ADA, "Ada Lovelace"]]),
    }),
    isSubtask: false,
    item,
    onAddSubtask: () => undefined,
    onChange,
    onClose: () => undefined,
    onDelete: () => undefined,
    onSetParent: () => undefined,
    parentCandidates: [],
    parentId: "",
  };
  const view = render(<TodoItemEditor {...props} />);
  return { onChange, select: view.getByLabelText("Assignee") };
}

test("the assignee picker offers the roster and writes the chosen user id", () => {
  const { onChange, select } = renderEditor("");
  expect(
    within(select)
      .getAllByRole("option")
      .map((option) => option.textContent),
  ).toEqual(["Unassigned", "You", "Ada Lovelace"]);
  fireEvent.change(select, { target: { value: ADA } });
  expect(onChange).toHaveBeenCalledWith({ assignee: ADA });
});

test("an assignee who left the roster stays selected, marked, and clearable", () => {
  const { onChange, select } = renderEditor(LEFT);
  expect((select as HTMLSelectElement).value).toBe(LEFT);
  expect(select.textContent).toContain("00000000… (not on roster)");
  fireEvent.change(select, { target: { value: "" } });
  expect(onChange).toHaveBeenCalledWith({ assignee: "" });
});
