import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  expectBusyFocusTrap,
  expectFocusWrapBoundaries,
  mountFocusedOpener,
} from "../../../../test/helpers/modalFocusTrapTestUtils";
import { ORG_MANAGER_LABELS } from "../labels";
import { CreateOrganizationDialog } from "./CreateOrganizationDialog";

afterEach(() => cleanup());

function DialogHarness({
  close,
  create,
  creating = false,
  isOpen = true,
}: {
  close: () => void;
  create: (organizationName: string) => void;
  creating?: boolean;
  isOpen?: boolean;
}) {
  return (
    <CreateOrganizationDialog
      closeCreateOrganizationDialog={close}
      createOrganization={create}
      creating={creating}
      error={null}
      isOpen={isOpen}
    />
  );
}

test("create organization dialog requires and submits an organization name", () => {
  const create = mock((_organizationName: string) => {});
  const view = render(<DialogHarness close={() => {}} create={create} />);
  const createButton = view.getByRole("button", {
    name: ORG_MANAGER_LABELS.create,
  }) as HTMLButtonElement;

  expect(createButton.disabled).toBe(true);

  fireEvent.change(view.getByLabelText(ORG_MANAGER_LABELS.organizationName), {
    target: { value: "Acme" },
  });
  fireEvent.click(createButton);

  expect(create).toHaveBeenCalledWith("Acme");
});

test("create organization dialog can be cancelled", () => {
  const close = mock(() => {});
  const view = render(<DialogHarness close={close} create={() => {}} />);

  fireEvent.click(
    view.getByRole("button", { name: ORG_MANAGER_LABELS.cancel }),
  );

  expect(close).toHaveBeenCalledTimes(1);
});

test("create organization dialog mounts as a body-level overlay", () => {
  const host = document.createElement("section");
  render(<DialogHarness close={() => {}} create={() => {}} />, {
    container: host,
  });

  expect(host.querySelector(".mini-app-modal-backdrop--viewport")).toBeNull();
  expect(
    document.body.querySelector(".mini-app-modal-backdrop--viewport"),
  ).toBeTruthy();
});

test("create organization dialog traps Tab focus in its portal, guards Escape while creating, and restores focus", () => {
  const { cleanupOpener, opener } = mountFocusedOpener();
  try {
    const close = mock(() => {});
    const view = render(<DialogHarness close={close} create={() => {}} />);
    const dialog = view.getByRole("dialog", {
      name: ORG_MANAGER_LABELS.newOrganizationAction,
    });
    const input = view.getByLabelText(ORG_MANAGER_LABELS.organizationName);
    const createButton = view.getByRole("button", {
      name: ORG_MANAGER_LABELS.create,
    });

    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "Acme" } });
    expectFocusWrapBoundaries(input, createButton);

    view.rerender(<DialogHarness close={close} create={() => {}} creating />);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(close).toHaveBeenCalledTimes(0);
    expectBusyFocusTrap(dialog, opener);

    view.rerender(
      <DialogHarness close={close} create={() => {}} creating={false} />,
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(close).toHaveBeenCalledTimes(1);

    view.rerender(
      <DialogHarness close={close} create={() => {}} isOpen={false} />,
    );
    expect(document.activeElement).toBe(opener);

    // Reopening starts with an empty draft.
    view.rerender(<DialogHarness close={close} create={() => {}} isOpen />);
    const reopenedInput = view.getByLabelText(
      ORG_MANAGER_LABELS.organizationName,
    );
    expect(
      reopenedInput instanceof HTMLInputElement && reopenedInput.value,
    ).toBe("");
  } finally {
    cleanupOpener();
  }
});
