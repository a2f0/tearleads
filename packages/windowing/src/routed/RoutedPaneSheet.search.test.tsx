import { afterEach, expect, test } from "bun:test";
import { act, fireEvent, type RenderResult } from "@testing-library/react";
import {
  forceMobileRoutedTier,
  forceTabletRoutedTier,
  renderRoutedPane,
} from "./routedPane.testUtils";

let cleanup: Array<() => void> = [];

afterEach(() => {
  for (const restore of cleanup.reverse()) restore();
  cleanup = [];
});

function openMobileLauncher(): {
  search: HTMLInputElement;
  sheet: HTMLElement;
  view: RenderResult;
} {
  cleanup.push(forceMobileRoutedTier());
  const view = renderRoutedPane();
  cleanup.push(() => view.unmount());
  fireEvent.click(view.getByRole("button", { name: "Menu" }));
  const sheet = view.container.querySelector<HTMLElement>(".routed-pane-sheet");
  if (!sheet) throw new Error("Expected the launcher sheet.");
  const search = view.getByRole("searchbox", { name: "Search apps" });
  if (!(search instanceof HTMLInputElement)) {
    throw new Error("Expected the launcher search field.");
  }
  return { search, sheet, view };
}

function tileLabels(sheet: HTMLElement): Array<string | null> {
  return Array.from(
    sheet.querySelectorAll(".routed-pane-sheet-tile"),
    (tile) => tile.textContent,
  );
}

test("the launcher opens focused on a search that filters its tiles", () => {
  const { search, sheet, view } = openMobileLauncher();
  expect(document.activeElement).toBe(search);
  expect(tileLabels(sheet)).toEqual(["Explorer", "Contacts", "Notes"]);

  // The search holds the height the sheet had when it began, not the
  // shorter one its narrowed matches leave.
  const setSheetHeight = (height: number) =>
    Object.defineProperty(sheet, "offsetHeight", {
      configurable: true,
      value: height,
    });
  setSheetHeight(420);
  fireEvent.change(search, { target: { value: "n" } });
  expect(tileLabels(sheet)).toEqual(["Notes", "Contacts"]);
  setSheetHeight(160);
  fireEvent.change(search, { target: { value: "no" } });
  expect(sheet.style.getPropertyValue("--routed-sheet-locked-height")).toBe(
    "420px",
  );
  const first = sheet.querySelector(".routed-pane-sheet-tile");
  expect(first?.getAttribute("data-default-match")).toBe("true");

  fireEvent.change(search, { target: { value: "zz" } });
  expect(tileLabels(sheet)).toEqual([]);
  expect(view.getByRole("status").textContent).toBe("No apps match “zz”");

  // Closing forgets the query.
  fireEvent.change(search, { target: { value: "c" } });
  fireEvent.click(view.getByRole("button", { name: "Close menu" }));
  expect(sheet.getAttribute("data-open")).toBe("false");
  fireEvent.click(view.getByRole("button", { name: "Menu" }));
  expect(search.value).toBe("");
  expect(tileLabels(sheet)).toEqual(["Explorer", "Contacts", "Notes"]);
  expect(sheet.style.getPropertyValue("--routed-sheet-locked-height")).toBe("");
});

test("Enter in the launcher search opens the first match", () => {
  const { search, view } = openMobileLauncher();

  // A blank query has no match to open.
  fireEvent.keyDown(search, { key: "Enter" });
  expect(view.getByText("Explorer content")).toBeTruthy();
  expect(
    view.container
      .querySelector(".routed-pane-sheet")
      ?.getAttribute("data-open"),
  ).toBe("true");

  fireEvent.change(search, { target: { value: "con" } });
  fireEvent.keyDown(search, { key: "Enter" });
  expect(view.getByText("Contacts content")).toBeTruthy();
  expect(
    view.container
      .querySelector(".routed-pane-sheet")
      ?.getAttribute("data-open"),
  ).toBe("false");
});

test("arrow keys move between the search and the tiles, and typing on a tile searches", () => {
  const { search, sheet } = openMobileLauncher();
  const [explorer] = sheet.querySelectorAll<HTMLElement>(
    ".routed-pane-sheet-tile",
  );
  if (!explorer) throw new Error("Expected an Explorer tile.");

  fireEvent.keyDown(search, { key: "ArrowDown" });
  expect(document.activeElement).toBe(explorer);
  fireEvent.keyDown(explorer, { key: "ArrowUp" });
  expect(document.activeElement).toBe(search);

  fireEvent.keyDown(search, { key: "ArrowDown" });
  fireEvent.keyDown(explorer, { key: "n" });
  expect(document.activeElement).toBe(search);
  expect(search.value).toBe("n");
  expect(tileLabels(sheet)).toEqual(["Notes", "Contacts"]);

  // Escape on a matching tile clears the search before it closes the sheet.
  fireEvent.keyDown(search, { key: "ArrowDown" });
  const notes = document.activeElement;
  if (!(notes instanceof HTMLElement)) throw new Error("Expected a tile.");
  act(() => fireEvent.keyDown(notes, { key: "Escape" }));
  expect(search.value).toBe("");
  expect(document.activeElement).toBe(search);
  expect(sheet.getAttribute("data-open")).toBe("true");
});

class TestVisualViewport extends EventTarget {
  height = window.innerHeight;
  offsetTop = 0;
  pageTop: number | undefined = 0;
  scale = 1;
}

function installVisualViewport(): TestVisualViewport {
  const original = window.visualViewport;
  const viewport = new TestVisualViewport();
  Reflect.set(window, "visualViewport", viewport);
  cleanup.push(() => Reflect.set(window, "visualViewport", original));
  return viewport;
}

test("a tablet bottom launcher opened over a native keyboard rises above it", () => {
  installVisualViewport();
  cleanup.push(forceTabletRoutedTier());
  // Like Capacitor's plugin, the host reports only changes: a keyboard that
  // was already up when the shell subscribed is never replayed.
  let notify: ((visible: boolean) => void) | null = null;
  const view = renderRoutedPane({
    subscribeKeyboardVisibility: (listener) => {
      notify = listener;
      return () => {
        notify = null;
      };
    },
  });
  cleanup.push(() => view.unmount());
  cleanup.push(() =>
    globalThis.localStorage.removeItem("windowing.launcherPlacement"),
  );
  fireEvent.click(
    view.getByRole("button", { name: "Move launcher to bottom" }),
  );
  const sheet = view.container.querySelector<HTMLElement>(".routed-pane-sheet");
  if (!sheet) throw new Error("Expected the launcher sheet.");
  expect(sheet.getAttribute("data-open")).toBe("false");

  act(() => notify?.(true));
  fireEvent.click(view.getByRole("button", { name: "Menu" }));
  expect(sheet.getAttribute("data-open")).toBe("true");
  expect(sheet.getAttribute("data-keyboard")).toBe("open");
  // A resizing WebView fills its resized pane via CSS fallbacks, never via
  // visual-viewport pixel overrides that can double-count the keyboard.
  expect(sheet.style.getPropertyValue("--routed-sheet-keyboard-inset")).toBe(
    "",
  );
  expect(sheet.style.getPropertyValue("--routed-sheet-available-height")).toBe(
    "",
  );
});

test("a native resizing WebView does not double-count keyboard inset during reflow", () => {
  const viewport = installVisualViewport();
  cleanup.push(forceMobileRoutedTier());
  let notify: ((visible: boolean) => void) | null = null;
  const view = renderRoutedPane({
    subscribeKeyboardVisibility: (listener) => {
      notify = listener;
      return () => {
        notify = null;
      };
    },
  });
  cleanup.push(() => view.unmount());
  fireEvent.click(view.getByRole("button", { name: "Menu" }));
  const sheet = view.container.querySelector<HTMLElement>(".routed-pane-sheet");
  if (!sheet) throw new Error("Expected the launcher sheet.");
  const pane = sheet.parentElement;
  if (!pane) throw new Error("Expected the routed pane.");
  // Simulate Capacitor ResizeNative firing resize before `100dvh` shrinks the
  // pane: visualViewport is 407px while pane still reports 667px.
  pane.getBoundingClientRect = () => new DOMRect(0, 0, 375, 667);
  act(() => {
    viewport.height = 407;
    notify?.(true);
    viewport.dispatchEvent(new Event("resize"));
  });

  expect(sheet.getAttribute("data-keyboard")).toBe("open");
  expect(sheet.style.getPropertyValue("--routed-sheet-keyboard-inset")).toBe(
    "",
  );
  expect(sheet.style.getPropertyValue("--routed-sheet-available-height")).toBe(
    "",
  );
});

test("opening the launcher focuses search without scrolling the viewport", () => {
  cleanup.push(forceMobileRoutedTier());
  const view = renderRoutedPane();
  cleanup.push(() => view.unmount());
  const search = view.getByRole("searchbox", {
    hidden: true,
    name: "Search apps",
  });
  const calls: Array<FocusOptions | undefined> = [];
  const originalFocus = search.focus.bind(search);
  search.focus = (options?: FocusOptions) => {
    calls.push(options);
    originalFocus(options);
  };

  fireEvent.click(view.getByRole("button", { name: "Menu" }));
  expect(calls).toEqual([{ preventScroll: true }]);
});

test("the raised launcher tracks iOS Safari scroll without double-counting offsetTop", () => {
  const viewport = installVisualViewport();
  const originalScrollY = Object.getOwnPropertyDescriptor(window, "scrollY");
  const setScrollY = (value: number) =>
    Object.defineProperty(window, "scrollY", {
      configurable: true,
      value,
    });
  cleanup.push(() => {
    if (originalScrollY) {
      Object.defineProperty(window, "scrollY", originalScrollY);
    } else {
      Reflect.deleteProperty(window, "scrollY");
    }
  });

  const { sheet } = openMobileLauncher();
  const pane = sheet.parentElement;
  if (!pane) throw new Error("Expected the routed pane.");
  let paneRect = new DOMRect(0, 0, 375, 549);
  pane.getBoundingClientRect = () => paneRect;

  // Keyboard opens with no scroll yet.
  act(() => {
    setScrollY(0);
    viewport.height = 314;
    viewport.offsetTop = 0;
    viewport.pageTop = 0;
    viewport.dispatchEvent(new Event("resize"));
  });
  expect(sheet.style.getPropertyValue("--routed-sheet-keyboard-inset")).toBe(
    "235px",
  );
  expect(sheet.style.getPropertyValue("--routed-sheet-available-height")).toBe(
    "314px",
  );

  // iOS Safari scrolls the layout viewport by 64px while also reporting
  // offsetTop = pageTop = 63.5px; rect is already shifted to -64..485.
  act(() => {
    setScrollY(64);
    paneRect = new DOMRect(0, -64, 375, 549);
    viewport.offsetTop = 63.5;
    viewport.pageTop = 63.5;
    viewport.dispatchEvent(new Event("scroll"));
  });
  expect(sheet.style.getPropertyValue("--routed-sheet-keyboard-inset")).toBe(
    "171px",
  );
  expect(sheet.style.getPropertyValue("--routed-sheet-available-height")).toBe(
    "314px",
  );

  // A window scroll without a visualViewport scroll event still clears the
  // stale inset instead of doubling the keyboard gap.
  act(() => {
    setScrollY(235);
    paneRect = new DOMRect(0, -235, 375, 549);
    viewport.offsetTop = 0;
    viewport.pageTop = 0;
    window.dispatchEvent(new Event("scroll"));
  });
  expect(sheet.style.getPropertyValue("--routed-sheet-keyboard-inset")).toBe(
    "0px",
  );
  expect(sheet.style.getPropertyValue("--routed-sheet-available-height")).toBe(
    "314px",
  );

  // When a minimal VisualViewport omits `pageTop`, fall back to `offsetTop`.
  act(() => {
    setScrollY(0);
    paneRect = new DOMRect(0, 0, 375, 549);
    viewport.pageTop = undefined;
    viewport.offsetTop = 40;
    viewport.dispatchEvent(new Event("scroll"));
  });
  expect(sheet.style.getPropertyValue("--routed-sheet-keyboard-inset")).toBe(
    "195px",
  );
  expect(sheet.style.getPropertyValue("--routed-sheet-available-height")).toBe(
    "314px",
  );
});

test("the raised launcher clears stale keyboard inset when its container resizes", () => {
  const viewport = installVisualViewport();
  const originalResizeObserver = globalThis.ResizeObserver;
  let observeCallback: ResizeObserverCallback | null = null;
  class StubResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      observeCallback = callback;
    }
    disconnect() {
      observeCallback = null;
    }
    observe() {}
    unobserve() {}
  }
  Reflect.set(globalThis, "ResizeObserver", StubResizeObserver);
  cleanup.push(() =>
    Reflect.set(globalThis, "ResizeObserver", originalResizeObserver),
  );

  const { sheet } = openMobileLauncher();
  const pane = sheet.parentElement;
  if (!pane) throw new Error("Expected the routed pane.");
  let paneRect = new DOMRect(0, 0, 375, 667);
  pane.getBoundingClientRect = () => paneRect;

  // Viewport shrinks to 407px before `100dvh` reflows the pane.
  act(() => {
    viewport.height = 407;
    viewport.dispatchEvent(new Event("resize"));
  });
  expect(sheet.style.getPropertyValue("--routed-sheet-keyboard-inset")).toBe(
    "260px",
  );

  // The pane finishes shrinking to 407px without another viewport resize event.
  act(() => {
    paneRect = new DOMRect(0, 0, 375, 407);
    observeCallback?.([], {} as ResizeObserver);
  });
  expect(sheet.style.getPropertyValue("--routed-sheet-keyboard-inset")).toBe(
    "0px",
  );
  expect(sheet.style.getPropertyValue("--routed-sheet-available-height")).toBe(
    "407px",
  );
});

test("the open launcher rises above a software keyboard into the room left", () => {
  const viewport = installVisualViewport();
  const { sheet } = openMobileLauncher();
  const pane = sheet.parentElement;
  if (!pane) throw new Error("Expected the routed pane.");
  pane.getBoundingClientRect = () => new DOMRect(0, 0, 400, window.innerHeight);
  expect(sheet.getAttribute("data-keyboard")).toBe("closed");

  const resize = (height: number) =>
    act(() => {
      viewport.height = height;
      viewport.dispatchEvent(new Event("resize"));
    });
  resize(window.innerHeight - 300);
  expect(sheet.getAttribute("data-keyboard")).toBe("open");
  expect(sheet.style.getPropertyValue("--routed-sheet-keyboard-inset")).toBe(
    "300px",
  );
  expect(sheet.style.getPropertyValue("--routed-sheet-available-height")).toBe(
    `${window.innerHeight - 300}px`,
  );

  resize(window.innerHeight);
  expect(sheet.getAttribute("data-keyboard")).toBe("closed");
  expect(sheet.style.getPropertyValue("--routed-sheet-keyboard-inset")).toBe(
    "",
  );
});

test("closing the launcher over a software keyboard lets the keyboard go", async () => {
  const viewport = installVisualViewport();
  const { search, sheet, view } = openMobileLauncher();
  act(() => {
    viewport.height = window.innerHeight - 300;
    viewport.dispatchEvent(new Event("resize"));
  });
  const taskbar = view.container.querySelector(".routed-pane-taskbar");
  expect(taskbar?.hasAttribute("hidden")).toBe(true);
  // A browser does not focus a button inside the hidden taskbar; happy-dom
  // does, so hold the Menu button to the browser's rule.
  const menu = view.getByRole("button", { name: "Menu", hidden: true });
  menu.focus = () => {};

  fireEvent.click(view.getByRole("button", { name: "Close menu" }));
  expect(sheet.getAttribute("data-open")).toBe("false");
  // The Menu button was hidden with the taskbar, so focus leaves the sheet
  // rather than staying in its field.
  expect(document.activeElement).not.toBe(search);
  await act(async () => {});
  expect(taskbar?.hasAttribute("hidden")).toBe(false);
});
