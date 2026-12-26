import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { createPortal } from "react-dom";
import { useRovingToolbar } from "../keyboard/rovingToolbar";
import { WindowMenuBar } from "./WindowMenuBar";
import {
  INITIAL_WINDOW_MENU_BAR_STATE,
  transitionWindowMenuBar,
} from "./windowMenuBarMachine";

afterEach(cleanup);

test("transitionWindowMenuBar bumps focusRequestId on re-open and clears focusEdge on hover", () => {
  const opened = transitionWindowMenuBar(
    INITIAL_WINDOW_MENU_BAR_STATE,
    { focusEdge: "first", index: 0, type: "open-menu" },
    2,
  );
  expect(opened).toEqual({
    activeIndex: 0,
    focusEdge: "first",
    focusRequestId: 1,
    openIndex: 0,
    status: "open",
  });

  const hovered = transitionWindowMenuBar(
    opened,
    { index: 1, type: "hover-trigger" },
    2,
  );
  expect(hovered).toEqual({
    activeIndex: 1,
    focusEdge: null,
    focusRequestId: 1,
    openIndex: 1,
    status: "open",
  });

  const reopenedSame = transitionWindowMenuBar(
    hovered,
    { focusEdge: "last", index: 1, type: "open-menu" },
    2,
  );
  expect(reopenedSame).toEqual({
    activeIndex: 1,
    focusEdge: "last",
    focusRequestId: 2,
    openIndex: 1,
    status: "open",
  });

  const closed = transitionWindowMenuBar(reopenedSame, { type: "close" }, 2);
  expect(closed).toEqual({ activeIndex: 1, status: "closed" });
});

test("WindowMenuBar focuses dropdown edges on an already-open trigger and does not steal focus on hover", async () => {
  const view = render(
    <WindowMenuBar
      menus={[
        {
          items: [
            { id: "new", label: "New", onClick: () => {} },
            { id: "close", label: "Close", onClick: () => {} },
          ],
          label: "File",
        },
        {
          items: [{ id: "zoom", label: "Zoom", onClick: () => {} }],
          label: "View",
        },
      ]}
    />,
  );

  const fileTrigger = view.getByRole("menuitem", { name: "File" });
  const viewTrigger = view.getByRole("menuitem", { name: "View" });

  // Open File via click (no dropdown focus edge requested), keep focus on trigger.
  fileTrigger.focus();
  fireEvent.click(fileTrigger);
  const newItem = await view.findByRole("menuitem", { name: "New" });
  const closeItem = view.getByRole("menuitem", { name: "Close" });
  expect(document.activeElement).toBe(fileTrigger);

  // Pressing ArrowDown on the already-open trigger focuses its first item.
  fireEvent.keyDown(fileTrigger, { key: "ArrowDown" });
  await waitFor(() => {
    expect(document.activeElement).toBe(newItem);
  });

  // Pressing ArrowUp after refocusing the already-open trigger focuses its last item.
  fileTrigger.focus();
  fireEvent.keyDown(fileTrigger, { key: "ArrowUp" });
  await waitFor(() => {
    expect(document.activeElement).toBe(closeItem);
  });

  // Hovering View switches the open menu without pulling focus from the trigger.
  fileTrigger.focus();
  fireEvent.mouseEnter(viewTrigger);
  const zoomItem = await view.findByRole("menuitem", { name: "Zoom" });
  expect(zoomItem).toBeTruthy();
  expect(document.activeElement).toBe(fileTrigger);
});

test("WindowMenuBar falls back to focusing the trigger when switching into a menu with no enabled items", async () => {
  const view = render(
    <WindowMenuBar
      menus={[
        {
          items: [{ id: "new", label: "New", onClick: () => {} }],
          label: "File",
        },
        {
          items: [
            {
              disabled: true,
              id: "only-disabled",
              label: "Only Disabled",
              onClick: () => {},
            },
          ],
          label: "Edit",
        },
      ]}
    />,
  );

  const fileTrigger = view.getByRole("menuitem", { name: "File" });
  const editTrigger = view.getByRole("menuitem", { name: "Edit" });

  fileTrigger.focus();
  fireEvent.keyDown(fileTrigger, { key: "ArrowDown" });
  const newItem = await view.findByRole("menuitem", { name: "New" });
  await waitFor(() => {
    expect(document.activeElement).toBe(newItem);
  });

  // Switching right to an all-disabled menu must keep focus on Edit's trigger
  // rather than dropping it to document.body.
  fireEvent.keyDown(newItem, { key: "ArrowRight" });
  await waitFor(() => {
    expect(document.activeElement).toBe(editTrigger);
  });
});

test("useRovingToolbar ignores focus events coming from portaled descendants outside the toolbar DOM", () => {
  function PortaledToolbarHarness() {
    const roving = useRovingToolbar<HTMLDivElement>();
    return (
      <div
        onFocusCapture={roving.onFocusCapture}
        onKeyDown={roving.onKeyDown}
        ref={roving.ref}
        role="toolbar"
      >
        <button type="button">First</button>
        <button type="button">Second</button>
        {createPortal(
          <div role="menu">
            <button type="button">Portaled Action</button>
          </div>,
          document.body,
        )}
      </div>
    );
  }

  const view = render(<PortaledToolbarHarness />);
  const first = view.getByRole("button", { name: "First" });
  const second = view.getByRole("button", { name: "Second" });
  const portaled = view.getByRole("button", { name: "Portaled Action" });

  first.focus();
  fireEvent.keyDown(first, { key: "ArrowRight" });
  expect(document.activeElement).toBe(second);
  expect(second.tabIndex).toBe(0);
  expect(first.tabIndex).toBe(-1);

  // Focusing the portaled button bubbles React onFocusCapture into the toolbar,
  // but must NOT reset the roving Tab stop back to First.
  portaled.focus();
  expect(second.tabIndex).toBe(0);
  expect(first.tabIndex).toBe(-1);
});

test("WindowMenuBar supports full WAI-ARIA menubar keyboard navigation", async () => {
  const onNew = mock(() => {});
  const onToggle = mock(() => {});
  const view = render(
    <WindowMenuBar
      menus={[
        {
          items: [
            { id: "new", label: "New", onClick: onNew },
            {
              disabled: true,
              id: "disabled",
              label: "Disabled",
              onClick: () => {},
            },
            { id: "close", label: "Close", onClick: () => {} },
          ],
          label: "File",
        },
        {
          items: [{ id: "toggle", label: "Toggle Sidebar", onClick: onToggle }],
          label: "View",
        },
      ]}
    />,
  );

  const fileTrigger = view.getByRole("menuitem", { name: "File" });
  const viewTrigger = view.getByRole("menuitem", { name: "View" });
  const expectRovingState = (active: HTMLElement, inactive: HTMLElement) => {
    expect(active.tabIndex).toBe(0);
    expect(inactive.tabIndex).toBe(-1);
  };
  expectRovingState(fileTrigger, viewTrigger);

  fileTrigger.focus();
  fireEvent.keyDown(fileTrigger, { key: "ArrowRight" });
  expect(document.activeElement).toBe(viewTrigger);
  expectRovingState(viewTrigger, fileTrigger);

  fireEvent.keyDown(viewTrigger, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(fileTrigger);

  fireEvent.keyDown(fileTrigger, { key: "ArrowDown" });
  const newItem = await view.findByRole("menuitem", { name: "New" });
  const closeItem = view.getByRole("menuitem", { name: "Close" });
  await waitFor(() => expect(document.activeElement).toBe(newItem));

  fireEvent.keyDown(newItem, { key: "ArrowDown" });
  expect(document.activeElement).toBe(closeItem);

  fireEvent.keyDown(closeItem, { key: "ArrowRight" });
  const toggleItem = await view.findByRole("menuitem", {
    name: "Toggle Sidebar",
  });
  await waitFor(() => expect(document.activeElement).toBe(toggleItem));

  fireEvent.keyDown(toggleItem, { key: "Escape" });
  expect(view.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(viewTrigger);
});

test("useRovingToolbar keeps a single Tab stop and moves with Left/Right/Home/End", () => {
  function DemoToolbar() {
    const [hideMiddle, setHideMiddle] = useState(false);
    const roving = useRovingToolbar<HTMLDivElement>();
    return (
      <div
        onFocusCapture={roving.onFocusCapture}
        onKeyDown={roving.onKeyDown}
        ref={roving.ref}
        role="toolbar"
      >
        <button type="button">First</button>
        {hideMiddle ? null : <button type="button">Second</button>}
        <button disabled type="button">
          Disabled
        </button>
        <button onClick={() => setHideMiddle(true)} type="button">
          Third
        </button>
      </div>
    );
  }

  const view = render(<DemoToolbar />);
  const first = view.getByRole("button", { name: "First" });
  const second = view.getByRole("button", { name: "Second" });
  const third = view.getByRole("button", { name: "Third" });

  expect(first.tabIndex).toBe(0);
  expect(second.tabIndex).toBe(-1);
  expect(third.tabIndex).toBe(-1);

  first.focus();
  fireEvent.keyDown(first, { key: "ArrowRight" });
  expect(document.activeElement).toBe(second);
  expect(second.tabIndex).toBe(0);
  expect(first.tabIndex).toBe(-1);

  fireEvent.keyDown(second, { key: "End" });
  expect(document.activeElement).toBe(third);
  expect(third.tabIndex).toBe(0);

  fireEvent.keyDown(third, { key: "Home" });
  expect(document.activeElement).toBe(first);
  expect(first.tabIndex).toBe(0);
});
