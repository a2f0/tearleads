import { afterEach, expect, test } from "bun:test";
import { act, fireEvent, type RenderResult } from "@testing-library/react";
import {
  initialRoutedSidebarExpanded,
  type RoutedPaneProps,
} from "./RoutedPane";
import {
  type ForcedRoutedTier,
  installTestVisualViewport,
  renderRoutedPane,
  renderTieredRoutedPane,
  TEST_LAUNCHER,
  TEST_LAUNCHER_APP_COUNT,
} from "./routedPane.testUtils";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

function mountTieredPane(
  tier: ForcedRoutedTier,
  props: Partial<RoutedPaneProps> = {},
): RenderResult {
  const { restore, view } = renderTieredRoutedPane(tier, props);
  cleanups.push(restore);
  return view;
}

function mountTieredPaneWithViewport(
  tier: ForcedRoutedTier,
  props: Partial<RoutedPaneProps> = {},
) {
  const viewport = installTestVisualViewport();
  cleanups.push(viewport.restore);
  const view = mountTieredPane(tier, props);
  return { view, viewport };
}

function getRoutedMain(container: HTMLElement): HTMLElement {
  const main = container.querySelector(".routed-pane-main");
  if (!(main instanceof HTMLElement)) {
    throw new Error("Expected routed pane main content.");
  }
  return main;
}

function appendFocusedInput(container: HTMLElement, type?: string) {
  const input = document.createElement("input");
  if (type) input.type = type;
  getRoutedMain(container).append(input);
  act(() => input.focus());
  return input;
}

function openMobileSheetAndDrag(options: {
  cancel?: boolean;
  clickAfter?: boolean;
  endY: number;
  onMidDrag?: (sheet: HTMLElement) => void;
}) {
  const view = mountTieredPane("mobile");
  const menuButton = view.getByRole("button", { name: "Menu" });
  fireEvent.click(menuButton);
  const handle = view.container.querySelector(
    ".routed-pane-sheet-handle",
  ) as HTMLButtonElement;
  const sheet = view.container.querySelector(
    ".routed-pane-sheet",
  ) as HTMLElement;

  fireEvent.pointerDown(handle, { button: 0, clientY: 600, pointerId: 1 });
  fireEvent.pointerMove(document, { clientY: options.endY, pointerId: 1 });
  options.onMidDrag?.(sheet);
  if (options.cancel) {
    fireEvent.pointerCancel(document, { clientY: options.endY, pointerId: 1 });
  } else {
    fireEvent.pointerUp(document, { clientY: options.endY, pointerId: 1 });
  }
  if (options.clickAfter ?? true) {
    fireEvent.click(handle);
  }
  return { menuButton, sheet };
}

const VISIBLE_NAV_ITEM_COUNT = TEST_LAUNCHER_APP_COUNT;

test("mobile starts every mini-app with the sidebar collapsed", () => {
  // The mobile sidebar is a dismissable overlay, so it must not auto-open —
  // even for apps whose tablet default is shown (e.g. explorer).
  for (const appId of ["explorer", "contacts", "notes"]) {
    expect(initialRoutedSidebarExpanded(TEST_LAUNCHER, "mobile", appId)).toBe(
      false,
    );
  }
});

test("tablet honours each mini-app's configured sidebar default", () => {
  // explorer has no initialShowSidebar override, so it defaults to shown.
  expect(
    initialRoutedSidebarExpanded(TEST_LAUNCHER, "tablet", "explorer"),
  ).toBe(true);
  // notes opts out of the default-shown sidebar.
  expect(initialRoutedSidebarExpanded(TEST_LAUNCHER, "tablet", "notes")).toBe(
    false,
  );
});

test("the root route shows the launcher's home app", () => {
  const view = renderRoutedPane();
  cleanups.push(() => view.unmount());
  expect(view.getByText("Explorer content")).toBeTruthy();
});

test("mobile routed shell opens the nav sheet from the bottom menu bar", () => {
  const view = mountTieredPane("mobile");
  const taskbar = view.container.querySelector(".routed-pane-taskbar");
  expect(taskbar).toBeTruthy();
  expect(view.container.querySelector(".routed-pane-hamburger")).toBeNull();

  const sheet = view.container.querySelector(".routed-pane-sheet");
  expect(sheet?.getAttribute("data-open")).toBe("false");

  // The sheet is a pure launcher of app tiles — no menu-list panel, so none
  // of the per-app contextual actions (Sync Lanes, Blob Browser) or the
  // system section ride along.
  expect(sheet?.querySelector(".routed-pane-nav-panel")).toBeNull();
  expect(sheet?.querySelectorAll(".routed-pane-sheet-tile").length ?? 0).toBe(
    VISIBLE_NAV_ITEM_COUNT,
  );

  const menuButton = view.getByRole("button", { name: "Menu" });
  expect(menuButton.getAttribute("aria-expanded")).toBe("false");

  fireEvent.click(menuButton);

  expect(menuButton.getAttribute("aria-expanded")).toBe("true");
  expect(sheet?.getAttribute("data-open")).toBe("true");

  // Once revealed, every routed mini-app is reachable as a tile. Home is not
  // among them: the root route resolves to Explorer, so a Home tile would
  // just be a second way to reach the Explorer tile's destination.
  expect(view.queryByRole("link", { name: "Home" })).toBeNull();
  expect(view.getByRole("link", { name: "Contacts" })).toBeTruthy();
});

test("mobile routed shell hides the taskbar while a text input is focused", () => {
  const { view, viewport } = mountTieredPaneWithViewport("mobile");
  const isTaskbarHidden = () =>
    view.container
      .querySelector(".routed-pane-taskbar")
      ?.hasAttribute("hidden");

  appendFocusedInput(view.container);
  expect(isTaskbarHidden()).toBe(false);

  viewport.setKeyboardVisible(true);
  expect(isTaskbarHidden()).toBe(true);

  viewport.setKeyboardVisible(false);
  expect(isTaskbarHidden()).toBe(false);

  appendFocusedInput(view.container, "file");
  viewport.setKeyboardVisible(true);
  expect(isTaskbarHidden()).toBe(false);
});

test("routed shell docks the host's strip directly above the taskbar", () => {
  const { view, viewport } = mountTieredPaneWithViewport("mobile", {
    renderAboveTaskbar: ({ keyboardVisible }) => (
      <div className="test-strip" hidden={keyboardVisible}>
        Strip
      </div>
    ),
  });
  const strip = view.container.querySelector(".test-strip");
  expect(strip?.parentElement?.className).toBe("routed-pane-above-taskbar");
  expect(strip?.parentElement?.nextElementSibling?.className).toBe(
    "routed-pane-taskbar",
  );

  // The strip shares the taskbar's fate under the software keyboard: both
  // give the shrunken viewport back to the content the user is typing into.
  appendFocusedInput(view.container);
  expect(strip?.hasAttribute("hidden")).toBe(false);

  viewport.setKeyboardVisible(true);
  expect(strip?.hasAttribute("hidden")).toBe(true);
});

test("tablet routed shell keeps the taskbar while a text input is focused", () => {
  const { view, viewport } = mountTieredPaneWithViewport("tablet");
  appendFocusedInput(view.container);
  viewport.setKeyboardVisible(true);
  expect(
    view.container
      .querySelector(".routed-pane-taskbar")
      ?.hasAttribute("hidden"),
  ).toBe(false);
});

test("mobile nav sheet handle tap dismisses the menu", () => {
  const { sheet } = openMobileSheetAndDrag({ endY: 602 });
  expect(sheet.getAttribute("data-open")).toBe("false");
});

test("mobile nav sheet handle snaps back after a short drag", () => {
  const { sheet } = openMobileSheetAndDrag({
    endY: 650,
    onMidDrag: (el) => {
      expect(el.style.transform).toBe("translateY(50px)");
    },
  });
  expect(sheet.getAttribute("data-open")).toBe("true");
  expect(sheet.style.transform).toBe("");
});

test("mobile nav sheet dismisses when its handle is dragged down", () => {
  const { menuButton, sheet } = openMobileSheetAndDrag({
    clickAfter: false,
    endY: 700,
  });
  expect(sheet.getAttribute("data-open")).toBe("false");
  fireEvent.click(menuButton);
  expect(sheet.getAttribute("data-open")).toBe("true");
});

test("mobile nav sheet pointer cancellation does not suppress the next tap", () => {
  const { sheet } = openMobileSheetAndDrag({ cancel: true, endY: 650 });
  expect(sheet.getAttribute("data-open")).toBe("false");
});

test("mobile nav sheet keeps its menu open after an upward drag", () => {
  const { sheet } = openMobileSheetAndDrag({ endY: 550 });
  expect(sheet.getAttribute("data-open")).toBe("true");
});

test("tablet rail carries app links only", () => {
  const view = mountTieredPane("tablet");
  fireEvent.click(view.getByRole("button", { name: "Expand navigation rail" }));

  const rail = view.container.querySelector(".routed-pane-rail");
  if (!(rail instanceof HTMLElement)) {
    throw new Error("Expected the tablet navigation rail.");
  }

  // One link per routed mini-app...
  expect(rail.querySelectorAll("a").length).toBe(VISIBLE_NAV_ITEM_COUNT);
  // ...each badged with its app glyph...
  expect(rail.querySelectorAll(".routed-pane-nav-link svg").length).toBe(
    VISIBLE_NAV_ITEM_COUNT,
  );
  // ...and only the rail controls, with per-app actions in the app bar.
  expect(rail.querySelectorAll("button").length).toBe(2);
  expect(rail.querySelector(".routed-pane-rail-toggle")).toBeTruthy();
  expect(rail.querySelector(".routed-pane-placement-button")).toBeTruthy();
});

// The pane is the focus of last resort for an overlay that covered it — the
// image viewer and the note attachment preview both portal into it and hand
// focus back here when their opener is gone. A plain <main> is not focusable, so
// that handoff silently drops to <body> without this.
test("the routed content pane is programmatically focusable", () => {
  const view = mountTieredPane("tablet");
  const main = getRoutedMain(view.container);

  expect(main.tabIndex).toBe(-1);
  act(() => main.focus());
  expect(document.activeElement).toBe(main);
});

test("tablet routed shell starts with the navigation rail collapsed", () => {
  const view = mountTieredPane("tablet");

  expect(view.container.querySelector(".routed-pane-title")?.textContent).toBe(
    "Explorer",
  );

  // The tablet/iPad tier now carries the same bottom taskbar as mobile
  // (centered logo + mode switch) in addition to its persistent rail.
  expect(view.container.querySelector(".routed-pane-taskbar")).toBeTruthy();

  // The rail now defaults to collapsed, so its nav panel (and the app links)
  // stays hidden behind the toggle until the user expands it.
  const railState = () =>
    view.container
      .querySelector(".routed-pane-rail")
      ?.getAttribute("data-state");
  expect(railState()).toBe("closed");
  expect(view.queryByRole("link", { name: "Contacts" })).toBeNull();
  expect(
    view
      .getByRole("button", { name: "Expand navigation rail" })
      .getAttribute("aria-expanded"),
  ).toBe("false");

  fireEvent.click(view.getByRole("button", { name: "Expand navigation rail" }));
  expect(railState()).toBe("open");
  expect(view.getByRole("link", { name: "Contacts" })).toBeTruthy();

  fireEvent.click(
    view.getByRole("button", { name: "Collapse navigation rail" }),
  );
  expect(railState()).toBe("closed");
  expect(view.queryByRole("link", { name: "Contacts" })).toBeNull();
});
