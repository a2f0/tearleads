import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import {
  expectBusyFocusTrap,
  expectFocusWrapBoundaries,
  mountFocusedOpener,
} from "../../../../test/helpers/modalFocusTrapTestUtils";
import { ORG_MANAGER_BUSY_LABELS } from "../grants/busyLabels";
import { ORG_MANAGER_LABELS } from "../labels";
import { CreateGroupDialog } from "./CreateGroupDialog";

afterEach(cleanup);

function dialogElement(
  mutating: boolean,
  options: {
    allowed?: boolean;
    close?: () => void;
    create?: () => void;
    isOpen?: boolean;
  } = {},
) {
  return (
    <CreateGroupDialog
      canCreateGroup={options.allowed ?? true}
      closeCreateGroupDialog={options.close ?? (() => undefined)}
      createGroup={options.create ?? (() => undefined)}
      error={null}
      groupNameDraft="Operators"
      isOpen={options.isOpen ?? true}
      mutating={mutating}
      setGroupNameDraft={() => undefined}
    />
  );
}

function renderDialog(
  mutating: boolean,
  options: Parameters<typeof dialogElement>[1] = {},
) {
  return render(dialogElement(mutating, options));
}

test("create group dialog covers itself with one busy overlay while creating", () => {
  const view = renderDialog(true);
  const dialog = view.getByRole("dialog", {
    name: ORG_MANAGER_LABELS.newGroupAction,
  });

  // Creating cannot be cancelled, so the whole panel shows progress instead
  // of a spinner inside the Create button.
  const status = within(dialog).getByRole("status");
  expect(status.className).toBe("mini-app-modal-busy");
  expect(status.textContent).toContain(ORG_MANAGER_BUSY_LABELS.creatingGroup);
  expect(dialog.querySelector(".mini-app-button-spinner")).toBeNull();
});

test("create group dialog shows no overlay while idle", () => {
  const view = renderDialog(false);
  expect(view.queryByRole("status")).toBeNull();
});

test("create group dialog traps Tab focus, guards Escape while mutating, and restores focus", () => {
  const { cleanupOpener, opener } = mountFocusedOpener();
  try {
    const close = mock(() => undefined);
    const view = renderDialog(false, { close });
    const dialog = view.getByRole("dialog", {
      name: ORG_MANAGER_LABELS.newGroupAction,
    });
    const input = view.getByLabelText(ORG_MANAGER_LABELS.groupName);
    const createButton = view.getByRole("button", {
      name: ORG_MANAGER_LABELS.create,
    });

    expect(document.activeElement).toBe(input);
    expectFocusWrapBoundaries(input, createButton);

    view.rerender(dialogElement(true, { close }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(close).toHaveBeenCalledTimes(0);
    expectBusyFocusTrap(dialog, opener);

    view.rerender(dialogElement(false, { close }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(close).toHaveBeenCalledTimes(1);

    view.rerender(dialogElement(false, { close, isOpen: false }));
    expect(document.activeElement).toBe(opener);
  } finally {
    cleanupOpener();
  }
});

test("create group dialog submits once, and not while creating or without permission", () => {
  const create = mock(() => undefined);
  const view = renderDialog(false, { create });
  const submit = () => {
    const form = view.getByRole("dialog").querySelector("form");
    if (!form) throw new Error("Expected the dialog form.");
    fireEvent.submit(form);
  };
  submit();
  expect(create).toHaveBeenCalledTimes(1);

  view.rerender(dialogElement(true, { create }));
  submit();
  view.rerender(dialogElement(false, { allowed: false, create }));
  submit();
  expect(create).toHaveBeenCalledTimes(1);
  expect(
    view.getByLabelText(ORG_MANAGER_LABELS.groupName).hasAttribute("disabled"),
  ).toBe(true);
});
