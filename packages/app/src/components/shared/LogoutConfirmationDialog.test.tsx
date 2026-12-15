import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { LogoutConfirmationDialog } from "./LogoutConfirmationDialog";

afterEach(() => cleanup());

function renderDialog(
  overrides: Partial<Parameters<typeof LogoutConfirmationDialog>[0]> = {},
) {
  const confirmCalls: Array<{ keepLocalData: boolean }> = [];
  let cancelCount = 0;
  const view = render(
    <LogoutConfirmationDialog
      busy={false}
      isOpen
      onCancel={() => {
        cancelCount += 1;
      }}
      onConfirm={(input) => confirmCalls.push(input)}
      {...overrides}
    />,
  );
  return { confirmCalls, getCancelCount: () => cancelCount, view };
}

test("does not render when closed", () => {
  const view = render(
    <LogoutConfirmationDialog
      busy={false}
      isOpen={false}
      onCancel={() => {}}
      onConfirm={() => {}}
    />,
  );
  expect(view.queryByRole("dialog")).toBeNull();
});

test("keeps local data by default and confirms with keepLocalData true", () => {
  const { confirmCalls, view } = renderDialog();

  const checkbox = view.getByRole("checkbox") as HTMLInputElement;
  expect(checkbox.checked).toBe(true);
  expect(checkbox.classList.contains("mini-app-checkbox")).toBe(true);
  // The destructive warning is hidden while data is kept.
  expect(view.queryByText(/permanently destroyed/u)).toBeNull();

  fireEvent.click(view.getByRole("button", { name: "Log Out" }));
  expect(confirmCalls).toEqual([{ keepLocalData: true }]);
});

test("confirms with keepLocalData false once the checkbox is cleared", () => {
  const { confirmCalls, view } = renderDialog();

  const checkbox = view.getByRole("checkbox") as HTMLInputElement;
  fireEvent.click(checkbox);
  expect(checkbox.checked).toBe(false);
  // Clearing the checkbox surfaces the destructive warning.
  expect(view.getByText(/permanently destroyed/u)).toBeDefined();

  fireEvent.click(view.getByRole("button", { name: "Log Out" }));
  expect(confirmCalls).toEqual([{ keepLocalData: false }]);
});

test("cancel invokes onCancel without confirming", () => {
  const { confirmCalls, getCancelCount, view } = renderDialog();

  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  expect(getCancelCount()).toBe(1);
  expect(confirmCalls).toEqual([]);
});

test("does not confirm while busy", () => {
  const { confirmCalls, view } = renderDialog({ busy: true });

  const form = view.getByRole("dialog").querySelector("form");
  if (!form) {
    throw new Error("Expected the logout dialog form.");
  }
  fireEvent.submit(form);
  expect(confirmCalls).toEqual([]);
});

test("escape cancels when idle, is ignored while busy, and restores opener focus", () => {
  const opener = document.createElement("button");
  document.body.append(opener);
  opener.focus();

  try {
    const busyView = renderDialog({ busy: true });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(busyView.getCancelCount()).toBe(0);
    busyView.view.unmount();

    opener.focus();
    const idleView = renderDialog({ busy: false });
    expect(document.activeElement).toBe(
      idleView.view.getByRole("button", { name: "Cancel" }),
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(idleView.getCancelCount()).toBe(1);
    idleView.view.unmount();
    expect(document.activeElement).toBe(opener);
  } finally {
    opener.remove();
  }
});

test("a device that always wipes offers no choice to keep local data and says what goes", () => {
  const { confirmCalls, view } = renderDialog({ alwaysWipesLocalData: true });

  expect(view.queryByRole("checkbox")).toBeNull();
  expect(view.queryByText("Keep local data on this device")).toBeNull();
  // The warning is up front, with best-effort removal and what a paired device needs afterwards.
  const warning = view.getByText(/permanently destroyed/u).textContent;
  expect(warning).toMatch(
    /try to remove this device from your account's Devices list/u,
  );
  expect(warning).toMatch(
    /pair this device again or restore your recovery key/u,
  );

  fireEvent.click(view.getByRole("button", { name: "Log Out" }));
  expect(confirmCalls).toEqual([{ keepLocalData: false }]);
});
