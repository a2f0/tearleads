import { afterEach, expect, test } from "bun:test";
import {
  useWindowActions,
  useWindowStateData,
  Window,
  WindowStateProvider,
} from "@tearleads/windowing";
import { act, cleanup, render } from "@testing-library/react";
import { useEffect, useRef } from "react";
import {
  MiniAppModalBackdrop,
  MiniAppModalPanel,
  useModalEscapeAndFocusRestore,
} from "../MiniAppLayout";

afterEach(cleanup);

function ModalWindowContent() {
  const firstRef = useRef<HTMLButtonElement>(null);
  useModalEscapeAndFocusRestore(() => undefined, firstRef);
  return (
    <>
      <button type="button">Covered background action</button>
      <MiniAppModalBackdrop role="presentation">
        <MiniAppModalPanel
          aria-label="Section dialog"
          aria-modal="true"
          role="dialog"
        >
          <button ref={firstRef} type="button">
            Modal first
          </button>
          <button type="button">Modal last</button>
        </MiniAppModalPanel>
      </MiniAppModalBackdrop>
    </>
  );
}

function PlainWindowContent() {
  return <button type="button">Other window action</button>;
}

function TwoRealWindowsHarness() {
  const { windows } = useWindowStateData();
  const { create } = useWindowActions();

  useEffect(() => {
    create("Modal Window", 0, 0, ModalWindowContent);
    create("Plain Window", 40, 40, PlainWindowContent);
  }, [create]);

  return (
    <div>
      {windows.map((entry) => (
        <Window key={entry.id} windowId={entry.id} />
      ))}
    </div>
  );
}

function dispatchBubblingTab(
  target: HTMLElement,
  shiftKey = false,
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key: "Tab",
    shiftKey,
  });
  target.dispatchEvent(event);
  return event;
}

test("Tab from a window content pane behind a section modal pulls focus into the modal instead of covered background controls", () => {
  const view = render(
    <WindowStateProvider>
      <TwoRealWindowsHarness />
    </WindowStateProvider>,
  );

  const modalFirst = view.getByRole("button", { name: "Modal first" });
  const modalLast = view.getByRole("button", { name: "Modal last" });
  const otherWindowAction = view.getByRole("button", {
    name: "Other window action",
  });

  const modalDialog = view.getByRole("dialog", { name: "Section dialog" });
  expect(modalDialog.getAttribute("tabindex")).toBe("-1");
  const modalWindowPane = modalDialog.closest<HTMLElement>(
    '[data-keyboard-pane="content"]',
  );
  const otherWindowPane = otherWindowAction.closest<HTMLElement>(
    '[data-keyboard-pane="content"]',
  );
  if (!modalWindowPane || !otherWindowPane) {
    throw new Error("expected real Window content panes");
  }

  // Focus lands on the content pane behind the section modal (e.g. from a
  // programmatic pane focus or backdrop click): bubbling Tab from the pane must
  // enter the modal rather than letting Window's pane handler focus the covered
  // background button behind it.
  act(() => modalWindowPane.focus());
  expect(document.activeElement).toBe(modalWindowPane);
  const forwardEvent = dispatchBubblingTab(modalWindowPane);
  expect(forwardEvent.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(modalFirst);

  // Shift+Tab from the covered pane wraps to the modal's last button.
  act(() => modalWindowPane.focus());
  const backwardEvent = dispatchBubblingTab(modalWindowPane, true);
  expect(backwardEvent.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(modalLast);

  // Meanwhile, bubbling Tab from the OTHER real window's content pane still
  // lets that window's pane handler focus its own ordinary control.
  act(() => otherWindowPane.focus());
  dispatchBubblingTab(otherWindowPane);
  expect(document.activeElement).toBe(otherWindowAction);
});
