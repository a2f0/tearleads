import { afterEach, expect, test } from "bun:test";
import { FolderIcon } from "@phosphor-icons/react/dist/csr/Folder";
import { cleanup, fireEvent } from "@testing-library/react";
import type { LauncherDefinition } from "../launcher/launcherDefinition";
import { useWindowStatusBar } from "../window/WindowStatusBarContext";
import { renderRoutedPane, TEST_LAUNCHER } from "./routedPane.testUtils";

afterEach(cleanup);

const EXPLORER_STATUS = <span>Indexing 3 of 9</span>;

function ExplorerWithStatusBar() {
  useWindowStatusBar(EXPLORER_STATUS);
  return <div>Explorer content</div>;
}

const STATUS_BAR_LAUNCHER: LauncherDefinition = {
  ...TEST_LAUNCHER,
  apps: {
    ...TEST_LAUNCHER.apps,
    explorer: {
      createComponent: () => ExplorerWithStatusBar,
      icon: FolderIcon,
      title: "Explorer",
    },
  },
};

test("an app that claims the status bar gets a row below the content pane", () => {
  const view = renderRoutedPane({}, STATUS_BAR_LAUNCHER);

  const statusBar = view.container.querySelector(".routed-pane-statusbar");
  expect(statusBar?.textContent).toBe("Indexing 3 of 9");
  // The row sits between the content pane and the taskbar chrome.
  expect(statusBar?.previousElementSibling?.classList).toContain(
    "routed-pane-main",
  );
});

test("the status bar leaves with the app that claimed it", () => {
  const view = renderRoutedPane({}, STATUS_BAR_LAUNCHER);
  expect(view.container.querySelector(".routed-pane-statusbar")).not.toBeNull();

  fireEvent.click(view.getByRole("button", { name: "Menu" }));
  fireEvent.click(view.getByRole("link", { name: "Contacts" }));

  expect(view.getByText("Contacts content")).toBeTruthy();
  expect(view.container.querySelector(".routed-pane-statusbar")).toBeNull();
});

test("apps that never claim the status bar get no row", () => {
  const view = renderRoutedPane();

  expect(view.getByText("Explorer content")).toBeTruthy();
  expect(view.container.querySelector(".routed-pane-statusbar")).toBeNull();
});
