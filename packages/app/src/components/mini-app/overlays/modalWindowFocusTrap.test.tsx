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
import { useEffect, useRef } from "react";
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
  act(() => {
    target.dispatchEvent(event);
  });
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
  const view = render(
    <WindowStateProvider>
      <TwoRealWindowsHarness />
    </WindowStateProvider>,
  );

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

  // 3. In the routed shell, a pane-scoped modal leaves the nav rail operable
  // while still pulling Tab back from the covered content pane itself.
  cleanup();
  function RoutedPaneModalHarness() {
    const firstRef = useRef<HTMLButtonElement>(null);
    useModalEscapeAndFocusRestore(() => undefined, firstRef);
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
          <MiniAppModalBackdrop role="presentation">
            <MiniAppModalPanel
              aria-label="Routed preview"
              aria-modal="true"
              role="dialog"
            >
              <button ref={firstRef} type="button">
                Preview close
              </button>
            </MiniAppModalPanel>
          </MiniAppModalBackdrop>
        </main>
      </div>
    );
  }

  const routed = render(<RoutedPaneModalHarness />);
  const navLink = routed.getByRole("link", { name: "Explorer" });
  const coveredButton = routed.getByRole("button", {
    name: "Covered note button",
  });
  const previewClose = routed.getByRole("button", { name: "Preview close" });

  act(() => navLink.focus());
  expect(dispatchBubblingTab(navLink).defaultPrevented).toBe(false);
  expect(document.activeElement).toBe(navLink);

  act(() => coveredButton.focus());
  expect(dispatchBubblingTab(coveredButton).defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(previewClose);
});

test("Escape closes a focused image viewer in window B without dismissing a section modal in window A", () => {
  let modalCloses = 0;
  let viewerCloses = 0;

  function WindowAModal() {
    const firstRef = useRef<HTMLButtonElement>(null);
    useModalEscapeAndFocusRestore(() => {
      modalCloses += 1;
    }, firstRef);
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
  }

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

  function TwoWindowsModalAndViewer() {
    const { windows } = useWindowStateData();
    const { create } = useWindowActions();
    useEffect(() => {
      create("Window A", 0, 0, WindowAModal);
      create("Window B", 40, 40, WindowBViewer);
    }, [create]);
    return (
      <div>
        {windows.map((entry) => (
          <Window key={entry.id} windowId={entry.id} />
        ))}
      </div>
    );
  }

  const view = render(
    <WindowStateProvider>
      <TwoWindowsModalAndViewer />
    </WindowStateProvider>,
  );

  const viewerClose = view.getByRole("button", { name: "Close" });
  expect(document.activeElement).toBe(viewerClose);

  act(() => {
    viewerClose.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Escape",
      }),
    );
  });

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
