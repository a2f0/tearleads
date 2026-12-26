import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { type ReactNode, StrictMode, useRef, useState } from "react";
import {
  MiniAppInput,
  MiniAppModalBackdrop,
  MiniAppModalBusyOverlay,
  MiniAppModalForm,
  MiniAppModalPanel,
  useModalEscapeAndFocusRestore,
} from "../MiniAppLayout";

afterEach(() => cleanup());

test("mini app modal primitives preserve classes and form behavior", () => {
  let submitted = false;
  const view = render(
    <MiniAppModalBackdrop className="custom-backdrop" role="presentation">
      <MiniAppModalPanel
        aria-label="Rename container"
        className="custom-panel"
        role="dialog"
      >
        <MiniAppModalForm
          className="custom-form"
          onSubmit={(event) => {
            event.preventDefault();
            submitted = true;
          }}
        >
          <h2>Rename</h2>
          <button type="submit">Save</button>
        </MiniAppModalForm>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>,
  );

  const dialog = view.getByRole("dialog", { name: "Rename container" });
  const form = dialog.querySelector("form");

  expect(view.container.firstElementChild?.className).toBe(
    "mini-app-modal-backdrop mini-app-modal-backdrop--takeover custom-backdrop",
  );
  expect(dialog.className).toBe(
    "mini-app-modal-panel mini-app-modal-panel--takeover custom-panel",
  );
  expect(form?.className).toBe("mini-app-modal-form custom-form");

  if (!form) throw new Error("modal form not found");
  fireEvent.submit(form);

  expect(submitted).toBe(true);
});

test("a modal backdrop names its layer, and a viewer can float instead", () => {
  const view = render(
    <>
      <MiniAppModalBackdrop data-testid="section" />
      <MiniAppModalBackdrop data-testid="raised" layer="raised" />
      <MiniAppModalBackdrop data-testid="viewport" layer="viewport" />
      <MiniAppModalBackdrop data-testid="floating" floating>
        <MiniAppModalPanel data-testid="floating-panel" floating />
      </MiniAppModalBackdrop>
    </>,
  );

  expect(view.getByTestId("section").className).toBe(
    "mini-app-modal-backdrop mini-app-modal-backdrop--takeover",
  );
  expect(view.getByTestId("raised").className).toBe(
    "mini-app-modal-backdrop mini-app-modal-backdrop--takeover mini-app-modal-backdrop--raised",
  );
  expect(view.getByTestId("viewport").className).toBe(
    "mini-app-modal-backdrop mini-app-modal-backdrop--takeover mini-app-modal-backdrop--viewport",
  );
  expect(view.getByTestId("floating").className).toBe(
    "mini-app-modal-backdrop mini-app-modal-backdrop--floating",
  );
  expect(view.getByTestId("floating-panel").className).toBe(
    "mini-app-modal-panel mini-app-modal-panel--floating",
  );
});

test("busy overlay resets takeover modal panel scrollTop on mount", () => {
  function BusyPanelHarness({ busy }: { busy: boolean }) {
    return (
      <MiniAppModalBackdrop role="presentation">
        <MiniAppModalPanel data-testid="panel" role="dialog">
          <div>Form body</div>
          {busy && <MiniAppModalBusyOverlay label="Saving..." />}
        </MiniAppModalPanel>
      </MiniAppModalBackdrop>
    );
  }

  const view = render(<BusyPanelHarness busy={false} />);
  const panel = view.getByTestId("panel");
  panel.scrollTop = 180;
  expect(panel.scrollTop).toBe(180);

  view.rerender(<BusyPanelHarness busy />);
  expect(panel.scrollTop).toBe(0);
});

test("useModalEscapeAndFocusRestore focuses target and restores opener under StrictMode", () => {
  function FocusDialog({ onClose }: { onClose: () => void }) {
    const inputRef = useRef<HTMLInputElement>(null);
    useModalEscapeAndFocusRestore(onClose, inputRef);
    return (
      <div role="dialog">
        <MiniAppInput aria-label="Confirm phrase" ref={inputRef} />
      </div>
    );
  }

  function Harness({ keepOpener = true }: { keepOpener?: boolean }) {
    const [open, setOpen] = useState(false);
    return (
      <StrictMode>
        <div>
          {keepOpener && (
            <button onClick={() => setOpen(true)} type="button">
              Open dialog
            </button>
          )}
          {open && <FocusDialog onClose={() => setOpen(false)} />}
        </div>
      </StrictMode>
    );
  }

  const view = render(<Harness />);
  const opener = view.getByRole("button", { name: "Open dialog" });
  act(() => opener.focus());
  fireEvent.click(opener);

  const input = view.getByLabelText("Confirm phrase");
  expect(document.activeElement).toBe(input);

  fireEvent.keyDown(document, { key: "Escape" });
  expect(view.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(opener);

  // If the triggering button was removed before closing, skip restoring to it.
  fireEvent.click(opener);
  view.rerender(<Harness keepOpener={false} />);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(view.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).not.toBe(opener);
});

test("useModalEscapeAndFocusRestore routes Escape to the focused or topmost modal in LIFO order", () => {
  const closed: string[] = [];

  function StackedDialog({
    busy = false,
    name,
  }: {
    busy?: boolean;
    name: string;
  }) {
    const closeRef = useRef<HTMLButtonElement>(null);
    useModalEscapeAndFocusRestore(() => {
      if (!busy) {
        closed.push(name);
      }
    }, closeRef);
    return (
      <div aria-label={name} role="dialog">
        <button ref={closeRef} type="button">
          Close {name}
        </button>
      </div>
    );
  }

  // An earlier busy/background modal must not swallow Escape from a newer modal.
  const view = render(
    <>
      <StackedDialog busy name="first" />
      <StackedDialog name="second" />
    </>,
  );

  fireEvent.keyDown(document, { key: "Escape" });
  expect(closed).toEqual(["second"]);

  // Focusing an earlier non-busy modal targets that modal instead of the topmost.
  view.rerender(
    <>
      <StackedDialog name="first" />
      <StackedDialog name="second" />
    </>,
  );
  act(() => {
    view.getByRole("button", { name: "Close first" }).focus();
  });
  fireEvent.keyDown(document, { key: "Escape" });
  expect(closed).toEqual(["second", "first"]);
});

function pressTab(
  options: KeyboardEventInit = {},
  prePrevent = false,
): boolean {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key: "Tab",
    ...options,
  });
  if (prePrevent) event.preventDefault();
  document.dispatchEvent(event);
  return event.defaultPrevented;
}

const getButton = (view: ReturnType<typeof render>, name: string) =>
  view.getByRole("button", { name });

function SimpleFocusTrapModal(props: {
  children?: ReactNode;
  middle?: boolean;
  name: string;
}) {
  const firstRef = useRef<HTMLButtonElement>(null);
  useModalEscapeAndFocusRestore(() => undefined, firstRef);
  return (
    <div aria-label={props.name} aria-modal="true" role="dialog">
      <button ref={firstRef} type="button">
        {props.name} first
      </button>
      {props.middle && <button type="button">{props.name} middle</button>}
      <button type="button">{props.name} last</button>
      {props.children}
    </div>
  );
}

test("useModalEscapeAndFocusRestore wraps Tab and Shift+Tab at boundaries while leaving middle moves native", () => {
  const view = render(
    <>
      <button type="button">Outside before</button>
      <SimpleFocusTrapModal middle name="main" />
      <button type="button">Outside after</button>
    </>,
  );
  const first = getButton(view, "main first");
  const middle = getButton(view, "main middle");
  const last = getButton(view, "main last");

  expect(document.activeElement).toBe(first);
  expect(pressTab({ shiftKey: true })).toBe(true);
  expect(document.activeElement).toBe(last);
  expect(pressTab()).toBe(true);
  expect(document.activeElement).toBe(first);

  // Middle and inward transitions let the browser advance naturally.
  expect(pressTab()).toBe(false);
  act(() => middle.focus());
  expect(pressTab()).toBe(false);
  expect(pressTab({ shiftKey: true })).toBe(false);
  act(() => last.focus());
  expect(pressTab({ shiftKey: true })).toBe(false);
});

test("useModalEscapeAndFocusRestore skips disabled, negative-tabindex, hidden, and inert elements", () => {
  function FilteredControlsDialog() {
    const firstRef = useRef<HTMLButtonElement>(null);
    useModalEscapeAndFocusRestore(() => undefined, firstRef);
    return (
      <div aria-modal="true" role="alertdialog">
        <button disabled type="button">
          Disabled
        </button>
        <button tabIndex={-1} type="button">
          NegTab
        </button>
        <div hidden>
          <button type="button">HiddenA</button>
        </div>
        <div inert={true}>
          <button type="button">InertA</button>
        </div>
        <button ref={firstRef} type="button">
          First active
        </button>
        <div
          contentEditable="true"
          data-testid="editable"
          suppressContentEditableWarning
        >
          Editable
        </div>
        <input disabled type="text" />
        <input type="hidden" value="secret" />
        <button hidden type="button">
          HiddenB
        </button>
      </div>
    );
  }

  const view = render(<FilteredControlsDialog />);
  const firstActive = getButton(view, "First active");
  const editable = view.getByTestId("editable");

  expect(document.activeElement).toBe(firstActive);
  expect(pressTab({ shiftKey: true })).toBe(true);
  expect(document.activeElement).toBe(editable);
  expect(pressTab()).toBe(true);
  expect(document.activeElement).toBe(firstActive);
});

test("useModalEscapeAndFocusRestore pulls escaped focus back and handles dialog or non-tabbable wrapper focus", () => {
  function WrapperFocusDialog() {
    const bodyRef = useRef<HTMLDivElement>(null);
    useModalEscapeAndFocusRestore(() => undefined, bodyRef);
    return (
      <>
        <button type="button">Outside trigger</button>
        <div aria-modal="true" data-testid="dialog" role="dialog" tabIndex={-1}>
          <div data-testid="body-wrapper" ref={bodyRef} tabIndex={-1}>
            <button type="button">Alpha</button>
            <button type="button">Omega</button>
            <div data-testid="note" tabIndex={-1}>
              End
            </div>
          </div>
        </div>
      </>
    );
  }
  const view = render(<WrapperFocusDialog />);
  const outside = getButton(view, "Outside trigger");
  const dialog = view.getByTestId("dialog");
  const wrapper = view.getByTestId("body-wrapper");
  const alpha = getButton(view, "Alpha");
  const omega = getButton(view, "Omega");
  const trailingNote = view.getByTestId("note");
  // Internal tabIndex={-1} wrapper: Shift+Tab wraps, Tab stays native.
  expect(document.activeElement).toBe(wrapper);
  expect(pressTab({ shiftKey: true })).toBe(true);
  expect(document.activeElement).toBe(omega);
  act(() => wrapper.focus());
  expect(pressTab()).toBe(false);
  // Dialog self-focus wraps on Shift+Tab; trailing non-tabbable focus wraps on Tab.
  act(() => dialog.focus());
  expect(pressTab({ shiftKey: true })).toBe(true);
  expect(document.activeElement).toBe(omega);
  act(() => trailingNote.focus());
  expect(pressTab()).toBe(true);
  expect(document.activeElement).toBe(alpha);
  // Escaped focus (outside control or document.body): Tab -> first, Shift+Tab -> last.
  act(() => outside.focus());
  expect(pressTab()).toBe(true);
  expect(document.activeElement).toBe(alpha);
  act(() => outside.focus());
  expect(pressTab({ shiftKey: true })).toBe(true);
  expect(document.activeElement).toBe(omega);
  act(() => outside.blur());
  expect(pressTab()).toBe(true);
  expect(document.activeElement).toBe(alpha);
});

test("useModalEscapeAndFocusRestore traps Tab during busy overlay and zero-tabbable transitions", () => {
  function BusyTransitionDialog(props: { busy: boolean; replace?: boolean }) {
    const cancelRef = useRef<HTMLButtonElement>(null);
    useModalEscapeAndFocusRestore(() => undefined, cancelRef);
    return (
      <>
        <button type="button">Background action</button>
        <MiniAppModalBackdrop role="presentation">
          <MiniAppModalPanel
            aria-modal="true"
            data-testid="busy-dialog"
            role="dialog"
          >
            {props.replace && props.busy ? null : (
              <div>
                <button disabled={props.busy} ref={cancelRef} type="button">
                  Cancel
                </button>
                <button disabled={props.busy} type="submit">
                  Confirm
                </button>
              </div>
            )}
            {props.busy && <MiniAppModalBusyOverlay label="Saving..." />}
          </MiniAppModalPanel>
        </MiniAppModalBackdrop>
      </>
    );
  }
  const view = render(<BusyTransitionDialog busy={false} />);
  const dialog = view.getByTestId("busy-dialog");
  const background = getButton(view, "Background action");
  view.rerender(<BusyTransitionDialog busy />);
  act(() => background.focus());
  expect(pressTab()).toBe(true);
  expect(document.activeElement).toBe(dialog);
  expect(dialog.getAttribute("tabindex")).toBe("-1");
  expect(pressTab({ shiftKey: true })).toBe(true);
  expect(document.activeElement).toBe(dialog);
  // Busy overlay unmounting the form (initialFocusRef -> null) stays trapped via cached dialog.
  view.rerender(<BusyTransitionDialog busy replace />);
  act(() => background.focus());
  expect(pressTab()).toBe(true);
  expect(document.activeElement).toBe(dialog);
});

test("useModalEscapeAndFocusRestore traps Tab strictly inside stacked and nested dialogs", () => {
  const view = render(
    <>
      <SimpleFocusTrapModal name="outer" />
      <SimpleFocusTrapModal name="top" />
    </>,
  );
  const outerFirst = getButton(view, "outer first");
  const outerLast = getButton(view, "outer last");
  const topFirst = getButton(view, "top first");
  const topLast = getButton(view, "top last");

  expect(document.activeElement).toBe(topFirst);
  expect(pressTab({ shiftKey: true })).toBe(true);
  expect(document.activeElement).toBe(topLast);
  expect(pressTab()).toBe(true);
  expect(document.activeElement).toBe(topFirst);

  act(() => outerLast.focus());
  expect(pressTab()).toBe(true);
  expect(document.activeElement).toBe(outerFirst);

  view.rerender(
    <SimpleFocusTrapModal name="parent">
      <SimpleFocusTrapModal name="nested" />
    </SimpleFocusTrapModal>,
  );
  const nestedFirst = getButton(view, "nested first");
  const nestedLast = getButton(view, "nested last");
  expect(document.activeElement).toBe(nestedFirst);
  expect(pressTab({ shiftKey: true })).toBe(true);
  expect(document.activeElement).toBe(nestedLast);
  expect(pressTab()).toBe(true);
  expect(document.activeElement).toBe(nestedFirst);
});

test("useModalEscapeAndFocusRestore ignores modified and prevented Tab, scopes recovery to its window, and yields to unregistered dialogs", () => {
  const twoWindows = (layer: "section" | "viewport" = "section") => (
    <>
      <section data-keyboard-pane-host="true" tabIndex={-1}>
        <button type="button">Window A background</button>
        <MiniAppModalBackdrop layer={layer} role="presentation">
          <SimpleFocusTrapModal name="window-a" />
        </MiniAppModalBackdrop>
      </section>
      <section data-keyboard-pane-host="true" tabIndex={-1}>
        <button type="button">Window B control</button>
        <div aria-modal="true" role="dialog">
          <button type="button">Unregistered dialog</button>
        </div>
      </section>
    </>
  );

  const view = render(twoWindows());
  const winABg = getButton(view, "Window A background");
  const winAFirst = getButton(view, "window-a first");
  const winALast = getButton(view, "window-a last");
  const winBCtrl = getButton(view, "Window B control");
  const unregistered = getButton(view, "Unregistered dialog");

  // Modified and already-prevented Tab events are ignored.
  act(() => winALast.focus());
  expect(pressTab({ ctrlKey: true })).toBe(false);
  expect(pressTab({ metaKey: true })).toBe(false);
  expect(pressTab({ altKey: true })).toBe(false);
  pressTab({}, true);
  expect(document.activeElement).toBe(winALast);

  // A section modal does not steal Tab from another window or an unregistered dialog.
  act(() => winBCtrl.focus());
  expect(pressTab()).toBe(false);
  expect(document.activeElement).toBe(winBCtrl);
  act(() => unregistered.focus());
  expect(pressTab()).toBe(false);
  expect(document.activeElement).toBe(unregistered);

  // Focus inside the modal's own pane host is pulled back; viewport covers all windows.
  act(() => winABg.focus());
  expect(pressTab()).toBe(true);
  expect(document.activeElement).toBe(winAFirst);
  view.rerender(twoWindows("viewport"));
  act(() => winBCtrl.focus());
  expect(pressTab()).toBe(true);
  expect(document.activeElement).toBe(winAFirst);
});
