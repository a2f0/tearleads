import { afterEach, expect, mock, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  type RenderResult,
  render,
} from "@testing-library/react";
import { createRef } from "react";
import {
  dispatchTab,
  expectBusyFocusTrap,
  expectFocusWrapBoundaries,
  mountFocusedOpener,
} from "../../../../test/helpers/modalFocusTrapTestUtils";
import { ExplorerModalLayer } from "./view";

afterEach(cleanup);

type ExplorerModalProps = Parameters<typeof ExplorerModalLayer>[0];

const targetOptions = [
  { icon: null, id: "archive-container", label: "Archive" },
  { icon: null, id: "work-container", label: "Work" },
];

function buildExplorerModal(overrides: Partial<ExplorerModalProps>) {
  return (
    <ExplorerModalLayer
      closeModal={() => undefined}
      draftName="Reports"
      draftTargetContainerId="archive-container"
      handleModalSubmit={(event) => event.preventDefault()}
      isSubmittingModal={false}
      modalError={null}
      modalState={{ mode: "rename", nodeId: "folder-1" }}
      moveTargetOptions={targetOptions}
      nameInputRef={createRef<HTMLInputElement>()}
      peerUserId={null}
      setDraftName={() => undefined}
      setDraftTargetContainerId={() => undefined}
      setModalError={() => undefined}
      targetSelectRef={createRef<HTMLButtonElement>()}
      {...overrides}
    />
  );
}

function withExplorerModal(
  overrides: Partial<ExplorerModalProps>,
  run: (ctx: {
    closeModal: ReturnType<typeof mock<() => void>>;
    opener: HTMLButtonElement;
    rerender: (next: Partial<ExplorerModalProps>) => void;
    view: RenderResult;
  }) => void,
): void {
  const { cleanupOpener, opener } = mountFocusedOpener();
  try {
    const closeModal = mock(() => undefined);
    const base: Partial<ExplorerModalProps> = {
      closeModal,
      nameInputRef: createRef<HTMLInputElement>(),
      targetSelectRef: createRef<HTMLButtonElement>(),
      ...overrides,
    };
    const view = render(buildExplorerModal(base));
    const rerender = (next: Partial<ExplorerModalProps>) =>
      view.rerender(buildExplorerModal({ ...base, ...next }));

    run({ closeModal, opener, rerender, view });

    rerender({ modalState: null });
    expect(document.activeElement).toBe(opener);
  } finally {
    cleanupOpener();
  }
}

test("rename modal selects container name, traps Tab focus, guards Escape while submitting, and restores focus", () => {
  withExplorerModal({}, ({ closeModal, opener, rerender, view }) => {
    const dialog = view.getByRole("dialog", { name: "Rename Container" });
    const input = view.getByLabelText("Container name");
    const submitButton = view.getByRole("button", { name: "Rename" });

    expect(document.activeElement).toBe(input);
    expect(input instanceof HTMLInputElement && input.selectionStart).toBe(0);
    expect(input instanceof HTMLInputElement && input.selectionEnd).toBe(
      "Reports".length,
    );
    expectFocusWrapBoundaries(input, submitButton);

    rerender({ isSubmittingModal: true });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(closeModal).toHaveBeenCalledTimes(0);
    expectBusyFocusTrap(dialog, opener);

    rerender({ isSubmittingModal: false });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(closeModal).toHaveBeenCalledTimes(1);
  });
});

test("move modal focuses destination select, lets open dropdown consume Escape first, and wraps Tab", () => {
  withExplorerModal(
    { modalState: { mode: "move", nodeId: "folder-1" } },
    ({ closeModal, view }) => {
      const selectTrigger = view.getByRole("combobox", {
        name: "Destination container",
      });
      const moveButton = view.getByRole("button", { name: "Move" });

      expect(document.activeElement).toBe(selectTrigger);
      expectFocusWrapBoundaries(selectTrigger, moveButton);

      fireEvent.click(selectTrigger);
      expect(view.getByRole("listbox")).toBeTruthy();
      fireEvent.keyDown(document.activeElement ?? document, { key: "Escape" });
      expect(view.queryByRole("listbox")).toBeNull();
      expect(closeModal).toHaveBeenCalledTimes(0);

      fireEvent.keyDown(document, { key: "Escape" });
      expect(closeModal).toHaveBeenCalledTimes(1);
    },
  );
});

test("confirmation modal focuses Cancel, wraps Tab, and restores focus on Escape", () => {
  withExplorerModal(
    { modalState: { mode: "purge", nodeId: "folder-1" } },
    ({ closeModal, view }) => {
      const cancelButton = view.getByRole("button", { name: "Cancel" });
      const confirmButton = view.getByRole("button", {
        name: "Delete Forever",
      });

      expect(document.activeElement).toBe(cancelButton);
      expectFocusWrapBoundaries(cancelButton, confirmButton);

      fireEvent.keyDown(document, { key: "Escape" });
      expect(closeModal).toHaveBeenCalledTimes(1);
    },
  );
});

test("move modal falls back initial focus to Cancel when no destinations are available", () => {
  withExplorerModal(
    {
      draftTargetContainerId: "",
      modalState: { mode: "move", nodeId: "folder-1" },
      moveTargetOptions: [],
    },
    ({ closeModal, view }) => {
      const cancelButton = view.getByRole("button", { name: "Cancel" });
      expect(document.activeElement).toBe(cancelButton);
      expect(dispatchTab()).toBe(true);
      expect(document.activeElement).toBe(cancelButton);
      expect(dispatchTab({ shiftKey: true })).toBe(true);
      expect(document.activeElement).toBe(cancelButton);

      fireEvent.keyDown(document, { key: "Escape" });
      expect(closeModal).toHaveBeenCalledTimes(1);
    },
  );
});
