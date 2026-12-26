import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  expectBusyFocusTrap,
  expectFocusWrapBoundaries,
  mountFocusedOpener,
} from "../../../../test/helpers/modalFocusTrapTestUtils";
import { ORG_MANAGER_LABELS } from "../labels";
import { ImportRosterUserDialog } from "./ImportRosterUserDialog";

afterEach(cleanup);

function renderDialog(
  overrides: Partial<Parameters<typeof ImportRosterUserDialog>[0]> = {},
) {
  return (
    <ImportRosterUserDialog
      canImportRosterUser
      closeImportUserDialog={() => undefined}
      error={null}
      importRosterUser={() => undefined}
      importUserIdDraft="user-2"
      isOpen
      mutating={false}
      setImportUserIdDraft={() => undefined}
      {...overrides}
    />
  );
}

test("import roster user dialog traps Tab focus, guards Escape while mutating, and restores focus", () => {
  const { cleanupOpener, opener } = mountFocusedOpener();
  try {
    const close = mock(() => undefined);
    const view = render(renderDialog({ closeImportUserDialog: close }));
    const dialog = view.getByRole("dialog", {
      name: ORG_MANAGER_LABELS.importUserAction,
    });
    const identityLinkInput = view.getByLabelText("Identity link");
    const cancelButton = view.getByRole("button", {
      name: ORG_MANAGER_LABELS.cancel,
    });
    const submitButton = view.getByRole("button", {
      name: ORG_MANAGER_LABELS.importUserSubmitAction,
    });

    expect(document.activeElement).toBe(identityLinkInput);
    expectFocusWrapBoundaries(identityLinkInput, cancelButton);

    fireEvent.change(view.getByLabelText(ORG_MANAGER_LABELS.firstName), {
      target: { value: "Ada" },
    });
    fireEvent.change(view.getByLabelText(ORG_MANAGER_LABELS.lastName), {
      target: { value: "Lovelace" },
    });
    expectFocusWrapBoundaries(identityLinkInput, submitButton);

    view.rerender(
      renderDialog({ closeImportUserDialog: close, mutating: true }),
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(close).toHaveBeenCalledTimes(0);
    expectBusyFocusTrap(dialog, opener);

    view.rerender(
      renderDialog({ closeImportUserDialog: close, mutating: false }),
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(close).toHaveBeenCalledTimes(1);

    view.rerender(
      renderDialog({ closeImportUserDialog: close, isOpen: false }),
    );
    expect(document.activeElement).toBe(opener);
  } finally {
    cleanupOpener();
  }
});
