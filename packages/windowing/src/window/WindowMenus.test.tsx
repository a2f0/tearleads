import { afterEach, expect, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  type RenderResult,
  waitFor,
} from "@testing-library/react";
import { useEffect, useMemo, useState } from "react";
import { renderSingleWindow } from "./desktop.testUtils";
import {
  useWindowBackAction,
  useWindowFileMenuItem,
  useWindowRefreshMenuItem,
  useWindowTitleBarAction,
} from "./WindowMenuContext";
import { useWindowSidebar } from "./WindowSidebarContext";

afterEach(cleanup);

function RegisteredSidebarContent() {
  const { setSidebar } = useWindowSidebar();

  useEffect(() => {
    setSidebar(<div>Registered Sidebar</div>);
    return () => setSidebar(null);
  }, [setSidebar]);

  return <div>Main Content</div>;
}

function NoSidebarContent() {
  return <div>Main Content</div>;
}

async function clickMenuEntry(
  view: RenderResult,
  menuName: string,
  itemLabel: string,
) {
  fireEvent.click(view.getByText(menuName));
  const item = await view.findByText(itemLabel);
  expect(item).toBeTruthy();
  fireEvent.click(item);
}

async function expectRenderedText(view: RenderResult, text: string) {
  expect(await view.findByText(text)).toBeTruthy();
}

test("registered refresh action appears in the toolbar and view menu", async () => {
  let refreshCount = 0;
  function RefreshableWindow() {
    useWindowRefreshMenuItem({
      onRefresh: () => {
        refreshCount += 1;
      },
    });
    return <div>Refreshable content</div>;
  }

  const view = renderSingleWindow("Refreshable", RefreshableWindow);
  await expectRenderedText(view, "Refreshable content");

  const refreshButton = view.getByRole("button", { name: "Refresh" });
  expect(refreshButton.closest(".window-toolbar")).not.toBeNull();
  fireEvent.click(refreshButton);
  expect(refreshCount).toBe(1);

  await clickMenuEntry(view, "View", "Refresh");
  expect(refreshCount).toBe(2);
});

test("registered file action appears in the file menu", async () => {
  let createCount = 0;
  function FileMenuWindow() {
    useWindowFileMenuItem({
      id: "test-new-structured-document",
      label: "New Document",
      onClick: () => {
        createCount += 1;
      },
    });
    return <div>File menu content</div>;
  }

  const view = renderSingleWindow("File Menu", FileMenuWindow);
  await expectRenderedText(view, "File menu content");

  await clickMenuEntry(view, "File", "New Document");
  expect(createCount).toBe(1);
});

test("registered title-bar and back actions render in the window toolbar row", async () => {
  let actionClicks = 0;
  let backClicks = 0;
  function ToolBarWindow() {
    const action = useMemo(
      () => ({
        icon: <span aria-hidden>i</span>,
        id: "toolbar-action",
        label: "Get Info",
        onClick: () => {
          actionClicks += 1;
        },
      }),
      [],
    );
    const back = useMemo(
      () => ({
        label: "Back to Container",
        onClick: () => {
          backClicks += 1;
        },
      }),
      [],
    );
    useWindowTitleBarAction(action);
    useWindowBackAction(back);
    return <div>Toolbar content</div>;
  }

  const view = renderSingleWindow("Toolbar", ToolBarWindow);
  await expectRenderedText(view, "Toolbar content");

  const toolbar = view.container.querySelector(".window-toolbar");
  expect(toolbar).not.toBeNull();

  const infoButton = view.getByRole("button", { name: "Get Info" });
  const backButton = view.getByRole("button", { name: "Back to Container" });
  expect(infoButton.closest(".window-toolbar")).toBe(toolbar);
  expect(backButton.closest(".window-toolbar")).toBe(toolbar);

  fireEvent.click(infoButton);
  fireEvent.click(backButton);

  expect(actionClicks).toBe(1);
  expect(backClicks).toBe(1);
});

test("equal-priority refresh actions prefer the first registered item", async () => {
  let firstRefreshCount = 0;
  let secondRefreshCount = 0;
  function MultiRefreshableWindow() {
    useWindowRefreshMenuItem({
      label: "First refresh",
      onRefresh: () => {
        firstRefreshCount += 1;
      },
    });
    useWindowRefreshMenuItem({
      label: "Second refresh",
      onRefresh: () => {
        secondRefreshCount += 1;
      },
    });
    return <div>Multi refreshable content</div>;
  }

  const view = renderSingleWindow("Multi Refreshable", MultiRefreshableWindow);
  await expectRenderedText(view, "Multi refreshable content");

  fireEvent.click(view.getByText("View"));
  const firstItem = await view.findByText("First refresh");
  expect(firstItem).toBeTruthy();
  expect(view.queryByText("Second refresh")).toBeNull();
  fireEvent.click(firstItem);

  expect(firstRefreshCount).toBe(1);
  expect(secondRefreshCount).toBe(0);
});

test("window can start with the sidebar hidden", async () => {
  const view = renderSingleWindow(
    "Sidebar Defaults",
    RegisteredSidebarContent,
    {
      createOptions: { initialShowSidebar: false },
    },
  );

  await expectRenderedText(view, "Main Content");
  expect(view.queryByText("Registered Sidebar")).toBeNull();

  await clickMenuEntry(view, "View", "Show Sidebar");
  await expectRenderedText(view, "Registered Sidebar");
});

test("window hides sidebar chrome until sidebar content is registered", async () => {
  const view = renderSingleWindow("No Sidebar", NoSidebarContent);
  await expectRenderedText(view, "Main Content");

  expect(view.container.querySelector(".window-sidebar-layout")).toBeNull();
  fireEvent.click(view.getByText("View"));
  await expectRenderedText(view, "Hide Status Bar");
  expect(view.queryByText("Show Sidebar")).toBeNull();
  expect(view.queryByText("Hide Sidebar")).toBeNull();
});

test("toggling the sidebar keeps window children mounted and preserves their state", async () => {
  let mountCount = 0;
  let unmountCount = 0;

  function StatefulSidebarContent() {
    const { setSidebar } = useWindowSidebar();
    const [count, setCount] = useState(0);

    useEffect(() => {
      mountCount += 1;
      setSidebar(<div>Stateful Sidebar</div>);
      return () => {
        unmountCount += 1;
        setSidebar(null);
      };
    }, [setSidebar]);

    return (
      <button type="button" onClick={() => setCount((value) => value + 1)}>
        Count: {count}
      </button>
    );
  }

  const view = renderSingleWindow("Stateful Window", StatefulSidebarContent, {
    createOptions: { initialShowSidebar: false },
  });

  const expectCounterMountedOnce = () => {
    expect(view.getByRole("button", { name: "Count: 1" })).toBeTruthy();
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);
  };

  fireEvent.click(await view.findByRole("button", { name: "Count: 0" }));
  expectCounterMountedOnce();

  await clickMenuEntry(view, "View", "Show Sidebar");
  await view.findByText("Stateful Sidebar");
  expectCounterMountedOnce();

  await clickMenuEntry(view, "View", "Hide Sidebar");
  await waitFor(() => {
    expect(view.queryByText("Stateful Sidebar")).toBeNull();
  });
  expectCounterMountedOnce();
});

test("window chrome renders no status bar band while idle", async () => {
  // The status bar only holds transient messages; an idle window must sit flush
  // on the taskbar rather than reserving a muted band above it.
  const view = renderSingleWindow("No Sidebar", NoSidebarContent);
  await expectRenderedText(view, "Main Content");

  expect(view.container.querySelector(".window-statusbar--shown")).toBeNull();
});
