import { afterEach, expect, test } from "bun:test";
import {
  useWindowActions,
  useWindowStateData,
  Window,
  WindowStateProvider,
} from "@tearleads/windowing";
import {
  act,
  cleanup,
  fireEvent,
  render,
  within,
} from "@testing-library/react";
import { type ComponentType, useEffect, useRef } from "react";
import {
  MiniAppImageViewer,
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

function renderTwoWindows(
  firstContent: ComponentType,
  secondContent: ComponentType,
) {
  function Harness() {
    const { windows } = useWindowStateData();
    const { create } = useWindowActions();
    useEffect(() => {
      create("Window A", 0, 0, firstContent);
      create("Window B", 40, 40, secondContent);
    }, [create]);
    return (
      <div>
        {windows.map((entry) => (
          <Window key={entry.id} windowId={entry.id} />
        ))}
      </div>
    );
  }
  return render(
    <WindowStateProvider>
      <Harness />
    </WindowStateProvider>,
  );
}

function dispatchBubblingKey(
  target: HTMLElement,
  key: "Tab" | "Escape",
  shiftKey = false,
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key,
    shiftKey,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

const dispatchBubblingTab = (target: HTMLElement, shiftKey = false) =>
  dispatchBubblingKey(target, "Tab", shiftKey);

test("Tab from a window content pane behind a section modal pulls focus into the modal instead of covered background controls", () => {
  const view = renderTwoWindows(ModalWindowContent, PlainWindowContent);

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

  // Focusing the modal window's root element (an ancestor of the dialog) still
  // recovers focus into the modal.
  const modalWindowRoot = modalDialog.closest<HTMLElement>(
    '[data-keyboard-pane-host="true"]',
  );
  if (!modalWindowRoot) {
    throw new Error("expected real Window host");
  }
  act(() => modalWindowRoot.focus());
  expect(dispatchBubblingTab(modalWindowRoot).defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(modalFirst);
});

test("Tab from an open window menu, titlebar, or routed nav rail is not hijacked by a section modal", () => {
  const view = renderTwoWindows(ModalWindowContent, PlainWindowContent);

  const modalDialog = view.getByRole("dialog", { name: "Section dialog" });
  const modalWindowRoot = modalDialog.closest<HTMLElement>(
    '[data-keyboard-pane-host="true"]',
  );
  if (!modalWindowRoot) {
    throw new Error("expected real Window host");
  }

  // 1. Open the window's File menu above the section modal: Tab must reach
  // WindowMenuBar's onKeyDown so the dropdown closes instead of staying stuck open.
  const fileMenuTrigger = within(modalWindowRoot).getByRole("menuitem", {
    name: "File",
  });
  fireEvent.click(fileMenuTrigger);
  const dropdown = within(modalWindowRoot).getByRole("menu");
  const firstMenuItem = within(dropdown).getAllByRole("menuitem")[0];
  if (!firstMenuItem) {
    throw new Error("expected a menuitem inside the File dropdown");
  }
  act(() => firstMenuItem.focus());
  const menuTab = dispatchBubblingTab(firstMenuItem);
  expect(menuTab.defaultPrevented).toBe(false);
  expect(within(modalWindowRoot).queryByRole("menu")).toBeNull();

  // 2. Titlebar buttons sit outside the covered content pane and keep native Tab.
  const closeWindowButton = within(modalWindowRoot).getByRole("button", {
    name: "Close window",
  });
  act(() => closeWindowButton.focus());
  expect(dispatchBubblingTab(closeWindowButton).defaultPrevented).toBe(false);
  expect(document.activeElement).toBe(closeWindowButton);

  // 3. In the routed shell, a pane-pinned floating preview leaves the nav rail
  // operable, whereas a takeover modal covers the entire `.routed-pane` (rail
  // included) and pulls Tab/Escape back from the covered rail.
  cleanup();
  let routedCloses = 0;
  function RoutedPaneModalHarness(props: { floating?: boolean }) {
    const firstRef = useRef<HTMLButtonElement>(null);
    useModalEscapeAndFocusRestore(() => {
      routedCloses += 1;
    }, firstRef);
    return (
      <div className="routed-pane" data-keyboard-pane-host="true">
        <nav data-keyboard-nav-rail="true">
          <a href="#explorer">Explorer</a>
        </nav>
        <main
          className="routed-pane-main"
          data-keyboard-pane="content"
          tabIndex={-1}
        >
          <button type="button">Covered note button</button>
          <MiniAppModalBackdrop
            floating={props.floating ?? false}
            role="presentation"
          >
            <MiniAppModalPanel
              aria-label="Routed modal"
              aria-modal="true"
              floating={props.floating ?? false}
              role="dialog"
            >
              <button ref={firstRef} type="button">
                Modal close
              </button>
            </MiniAppModalPanel>
          </MiniAppModalBackdrop>
        </main>
      </div>
    );
  }

  const routed = render(<RoutedPaneModalHarness floating />);
  const navLink = routed.getByRole("link", { name: "Explorer" });
  const coveredButton = routed.getByRole("button", {
    name: "Covered note button",
  });
  const modalClose = routed.getByRole("button", { name: "Modal close" });

  act(() => navLink.focus());
  expect(dispatchBubblingTab(navLink).defaultPrevented).toBe(false);
  expect(document.activeElement).toBe(navLink);

  act(() => coveredButton.focus());
  expect(dispatchBubblingTab(coveredButton).defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(modalClose);

  // Takeover modal anchors to `.routed-pane` and covers the nav rail too.
  routed.rerender(<RoutedPaneModalHarness />);
  act(() => navLink.focus());
  expect(dispatchBubblingTab(navLink).defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(modalClose);
  act(() => navLink.focus());
  dispatchBubblingKey(navLink, "Escape");
  expect(routedCloses).toBe(1);
});

function createCountingWindowModal(onClose: () => void) {
  return function CountingWindowModal() {
    const firstRef = useRef<HTMLButtonElement>(null);
    useModalEscapeAndFocusRestore(onClose, firstRef);
    return (
      <MiniAppModalBackdrop role="presentation">
        <MiniAppModalPanel
          aria-label="Window A modal"
          aria-modal="true"
          role="dialog"
        >
          <button ref={firstRef} type="button">
            Modal A button
          </button>
        </MiniAppModalPanel>
      </MiniAppModalBackdrop>
    );
  };
}

test("Escape from a plain uncovered control in another window or titlebar does not close a section modal", () => {
  let modalCloses = 0;
  const view = renderTwoWindows(
    createCountingWindowModal(() => {
      modalCloses += 1;
    }),
    PlainWindowContent,
  );

  const otherWindowAction = view.getByRole("button", {
    name: "Other window action",
  });
  const modalWindowRoot = view
    .getByRole("dialog", { name: "Window A modal" })
    .closest<HTMLElement>('[data-keyboard-pane-host="true"]');
  if (!modalWindowRoot) {
    throw new Error("expected Window A host");
  }
  const titlebarClose = within(modalWindowRoot).getByRole("button", {
    name: "Close window",
  });

  for (const control of [otherWindowAction, titlebarClose]) {
    act(() => control.focus());
    expect(dispatchBubblingKey(control, "Escape").defaultPrevented).toBe(false);
  }
  expect(modalCloses).toBe(0);
});

test("Escape closes a focused image viewer in window B without dismissing a section modal in window A", () => {
  let modalCloses = 0;
  let viewerCloses = 0;

  function WindowBViewer() {
    return (
      <MiniAppImageViewer
        label="window-b.png"
        onClose={() => {
          viewerCloses += 1;
        }}
        url="blob:window-b"
      />
    );
  }

  const view = renderTwoWindows(
    createCountingWindowModal(() => {
      modalCloses += 1;
    }),
    WindowBViewer,
  );

  const viewerClose = view.getByRole("button", { name: "Close" });
  expect(document.activeElement).toBe(viewerClose);
  dispatchBubblingKey(viewerClose, "Escape");

  expect(viewerCloses).toBe(1);
  expect(modalCloses).toBe(0);
});

test("screen image viewer yields body-fallback Tab when a registered modal is open", () => {
  function ModalOverViewer() {
    const buttonRef = useRef<HTMLButtonElement>(null);
    useModalEscapeAndFocusRestore(() => undefined, buttonRef);
    return (
      <>
        <MiniAppImageViewer
          label="photo.png"
          onClose={() => undefined}
          url="blob:photo"
        />
        <div aria-modal="true" role="dialog">
          <button ref={buttonRef} type="button">
            Modal action
          </button>
        </div>
      </>
    );
  }

  const view = render(<ModalOverViewer />);
  const modalAction = view.getByRole("button", { name: "Modal action" });
  act(() => {
    (document.activeElement as HTMLElement | null)?.blur();
  });
  const tabEvent = dispatchBubblingTab(document.body);
  expect(tabEvent.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(modalAction);
});

test("escapeDisabled intercepts Escape without invoking onClose until cleared", () => {
  let closeCount = 0;

  function BusyEscapeDialog({ busy }: { busy: boolean }) {
    const closeRef = useRef<HTMLButtonElement>(null);
    useModalEscapeAndFocusRestore(
      () => {
        closeCount += 1;
      },
      closeRef,
      { escapeDisabled: busy },
    );
    return (
      <div aria-modal="true" role="dialog">
        <button ref={closeRef} type="button">
          Close
        </button>
      </div>
    );
  }

  const view = render(<BusyEscapeDialog busy />);
  const blocked = dispatchBubblingKey(document.body, "Escape");
  expect(blocked.defaultPrevented).toBe(true);
  expect(closeCount).toBe(0);

  view.rerender(<BusyEscapeDialog busy={false} />);
  const allowed = dispatchBubblingKey(document.body, "Escape");
  expect(allowed.defaultPrevented).toBe(true);
  expect(closeCount).toBe(1);
});

test("deferred focus restore waits for a later macrotask re-enable and cancels if focus moves or a modal opens", async () => {
  function Dialog({ label }: { label: string }) {
    const closeRef = useRef<HTMLButtonElement>(null);
    useModalEscapeAndFocusRestore(() => undefined, closeRef);
    return (
      <div aria-label={label} aria-modal="true" role="dialog">
        <button ref={closeRef} type="button">
          Close {label}
        </button>
      </div>
    );
  }

  function Harness({
    open,
    openerDisabled,
    secondOpen = false,
  }: {
    open: boolean;
    openerDisabled: boolean;
    secondOpen?: boolean;
  }) {
    return (
      <>
        <button disabled={openerDisabled} type="button">
          Trigger
        </button>
        <button type="button">Other</button>
        {open && <Dialog label="First" />}
        {secondOpen && <Dialog label="Second" />}
      </>
    );
  }

  const view = render(<Harness open={false} openerDisabled={false} />);
  const trigger = view.getByRole("button", { name: "Trigger" });
  const other = view.getByRole("button", { name: "Other" });
  act(() => {
    trigger.focus();
  });

  // Close while disabled; re-enable only in a later macrotask (after microtasks).
  view.rerender(<Harness open openerDisabled />);
  view.rerender(<Harness open={false} openerDisabled />);
  await new Promise((resolve) => setTimeout(resolve, 10));
  view.rerender(<Harness open={false} openerDisabled={false} />);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(document.activeElement).toBe(trigger);

  // Moving focus to another control before the macrotask re-enable cancels restore.
  view.rerender(<Harness open openerDisabled />);
  view.rerender(<Harness open={false} openerDisabled />);
  act(() => {
    other.focus();
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  view.rerender(<Harness open={false} openerDisabled={false} />);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(document.activeElement).toBe(other);

  // Opening a newer modal before re-enable cancels restore so it never steals focus.
  act(() => {
    trigger.focus();
  });
  view.rerender(<Harness open openerDisabled />);
  view.rerender(<Harness open={false} openerDisabled secondOpen />);
  await new Promise((resolve) => setTimeout(resolve, 10));
  view.rerender(<Harness open={false} openerDisabled={false} secondOpen />);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(document.activeElement).toBe(
    view.getByRole("button", { name: "Close Second" }),
  );
});
