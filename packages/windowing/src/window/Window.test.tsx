import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { renderSeededWindows, renderSingleWindow } from "./desktop.testUtils";
import type { WindowEntry } from "./WindowStateProvider";

afterEach(cleanup);

const TWO_WINDOWS = [
  { title: "A", x: 0, y: 0 },
  { title: "B", x: 20, y: 20 },
];

function HostBoundary({
  children,
  entry,
}: PropsWithChildren<{ entry: WindowEntry }>) {
  return (
    <section aria-label={`boundary for ${entry.appId}`}>{children}</section>
  );
}

async function renderTwoWindows() {
  const view = renderSeededWindows(TWO_WINDOWS);
  await waitFor(() => {
    expect(view.getByText("A")).toBeTruthy();
    expect(view.getByText("B")).toBeTruthy();
  });
  const windowA = view.getByText("A").closest<HTMLDivElement>(".window");
  const windowB = view.getByText("B").closest<HTMLDivElement>(".window");
  if (!windowA || !windowB) throw new Error("window not found");
  const maximizeA =
    windowA.querySelector<HTMLButtonElement>(".window-maximize");
  if (!maximizeA) throw new Error("maximize button not found");
  return { maximizeA, view, windowA, windowB };
}

test("a host's content boundary wraps the window content with its entry", async () => {
  function Content() {
    return <p>window content</p>;
  }
  const view = renderSingleWindow("Owned", Content, {
    createOptions: { appId: "host-app" },
    windowProps: { ContentBoundary: HostBoundary },
  });

  const boundary = await view.findByRole("region", {
    name: "boundary for host-app",
  });
  expect(boundary.textContent).toBe("window content");
});

test("maximizing a background window brings it to the front", async () => {
  const { maximizeA, windowA, windowB } = await renderTwoWindows();

  expect(windowA.style.zIndex).toBe("1");
  expect(windowB.style.zIndex).toBe("2");

  fireEvent.click(maximizeA);

  expect(windowA.className).toContain("window--maximized");
  expect(windowA.style.zIndex).toBe("2");
  expect(windowB.style.zIndex).toBe("1");
});

test("clicking a background window brings it to the front", async () => {
  const { windowA, windowB } = await renderTwoWindows();

  expect(windowA.style.zIndex).toBe("1");
  expect(windowB.style.zIndex).toBe("2");

  fireEvent.pointerDown(windowA);

  expect(windowA.style.zIndex).toBe("2");
  expect(windowB.style.zIndex).toBe("1");
});

test("maximized window fills its parent via inline styles", async () => {
  const { maximizeA, windowA } = await renderTwoWindows();

  fireEvent.click(maximizeA);

  expect(windowA.className).toContain("window--maximized");

  const style = windowA.style;
  expect(style.top).toBe("0px");
  expect(style.left).toBe("0px");
  expect(style.width).toBe("100%");
  expect(style.height).toBe("100%");
});

test("right-clicking a rendered window title bar opens the window menu", async () => {
  const { view } = await renderTwoWindows();

  const titleBar = view.getAllByRole("toolbar")[0];
  if (!titleBar) throw new Error("title bar not found");

  fireEvent.pointerDown(titleBar, { button: 2 });
  fireEvent.contextMenu(titleBar, { clientX: 100, clientY: 120 });

  expect(view.getByText("Move Forward")).toBeTruthy();
  expect(view.getByText("Move Backward")).toBeTruthy();
});

test("an app window reserves its toolbar row for history Back by default", async () => {
  const view = renderSingleWindow("Routeless", undefined, {
    createOptions: { appId: "host-app" },
  });

  expect(await view.findByRole("toolbar", { name: "Toolbar" })).toBeTruthy();
});

test("an app window without history Back shows no empty toolbar row", async () => {
  const view = renderSingleWindow("Routeless", undefined, {
    createOptions: { appId: "host-app" },
    windowProps: { historyBack: false },
  });

  await view.findByRole("toolbar", { name: "Window controls" });
  expect(view.queryByRole("toolbar", { name: "Toolbar" })).toBeNull();
});
