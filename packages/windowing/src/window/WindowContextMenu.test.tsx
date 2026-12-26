import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { renderSingleWindow } from "./desktop.testUtils";

afterEach(cleanup);

async function renderContextMenuDesktop(options: {
  onDesktopContextMenu: () => void;
  onWindowContextMenu?: (() => void) | undefined;
}) {
  function ContextMenuWindow() {
    return (
      <button type="button" onContextMenu={options.onWindowContextMenu}>
        Window context target
      </button>
    );
  }
  const view = renderSingleWindow("Context Menu", ContextMenuWindow, {
    wrapSurface: (children) => (
      <section
        aria-label="Desktop"
        data-testid="desktop"
        onContextMenu={options.onDesktopContextMenu}
        role="application"
      >
        {children}
      </section>
    ),
  });
  await waitFor(() => {
    expect(view.getByText("Window context target")).toBeTruthy();
  });
  return view;
}

test("window context menus do not fall through to the desktop", async () => {
  let desktopContextMenuCount = 0;
  const view = await renderContextMenuDesktop({
    onDesktopContextMenu: () => {
      desktopContextMenuCount += 1;
    },
  });

  fireEvent.contextMenu(view.getByTestId("desktop"));
  expect(desktopContextMenuCount).toBe(1);

  fireEvent.contextMenu(view.getByText("Window context target"));
  expect(desktopContextMenuCount).toBe(1);
});

test("window context-menu trap preserves window-local handlers", async () => {
  let desktopContextMenuCount = 0;
  let windowContextMenuCount = 0;
  const view = await renderContextMenuDesktop({
    onDesktopContextMenu: () => {
      desktopContextMenuCount += 1;
    },
    onWindowContextMenu: () => {
      windowContextMenuCount += 1;
    },
  });

  fireEvent.contextMenu(view.getByText("Window context target"));

  expect(windowContextMenuCount).toBe(1);
  expect(desktopContextMenuCount).toBe(0);
});
