import { afterEach, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { focusPaneTarget, focusSiblingPane } from "./paneTargets";

afterEach(cleanup);

test("focusSiblingPane refuses to escape a modal mobile drawer into the obscured content pane", () => {
  const view = render(
    <div data-keyboard-pane-host="true">
      <div aria-modal="true" data-keyboard-pane="sidebar" role="dialog">
        <button data-keyboard-item-key="drawer-item" tabIndex={0} type="button">
          Drawer Folder
        </button>
      </div>
      <div data-keyboard-pane="content">
        <div data-keyboard-composite="true" data-keyboard-pane-primary="true">
          <button
            data-keyboard-item-key="hidden-item"
            hidden
            tabIndex={0}
            type="button"
          >
            Hidden Row
          </button>
          <button
            data-keyboard-item-key="visible-item"
            tabIndex={0}
            type="button"
          >
            Visible Row
          </button>
        </div>
      </div>
    </div>,
  );

  const drawerItem = view.getByRole("button", { name: "Drawer Folder" });
  const visibleRow = view.getByRole("button", { name: "Visible Row" });
  const contentPane = view.container.querySelector<HTMLElement>(
    '[data-keyboard-pane="content"]',
  );
  if (!contentPane) {
    throw new Error("Expected content pane.");
  }

  drawerItem.focus();
  expect(focusSiblingPane(drawerItem, "content")).toBe(false);
  expect(document.activeElement).toBe(drawerItem);

  // focusPaneTarget skips hidden roving items and focuses the visible one.
  expect(focusPaneTarget(contentPane)).toBe(true);
  expect(document.activeElement).toBe(visibleRow);
});
