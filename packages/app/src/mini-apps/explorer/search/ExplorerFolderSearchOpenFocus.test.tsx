import { afterEach, expect, spyOn, test } from "bun:test";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { useState } from "react";
import {
  containerDetailElement,
  createDeferredDocumentQueries,
  renderContainerDetail,
} from "../../../../test/helpers/explorer/containerDetailFixtures";
import { OPEN_SEARCH_FOCUS_WAIT_MS } from "../../shared/search/useOpenSearchFocus";
import {
  type ExplorerAutoFocusEvent,
  OPENING_EXPLORER_AUTO_FOCUS_STATE,
  transitionExplorerAutoFocus,
} from "../detail/explorerAutoFocusMachine";
import { useExplorerDetailAutoFocus } from "../detail/useExplorerDetailAutoFocus";
import { EXPLORER_LABELS } from "../labels";
import type { ExplorerFolderState } from "../shared/ExplorerFolderStatus";

afterEach(() => {
  cleanup();
});

function route(
  inContainerView: boolean,
  selectedId: string | null,
  noFolderToShow = false,
): ExplorerAutoFocusEvent {
  return { inContainerView, noFolderToShow, selectedId, type: "sync-route" };
}

const { documentQueries } = createDeferredDocumentQueries();

// Explorer's window around the folder pane, spending the request the way the
// detail panel's machine does: once consumed, the folder is no longer asked.
interface OpeningFolderProps {
  hidden?: boolean;
  // A window can take focus; the routed shell's pane cannot.
  routedPane?: boolean;
  openingFocus?: Element | null;
  requested?: boolean;
}

function OpeningFolder(props: OpeningFolderProps & { onConsumed: () => void }) {
  const [requested, setRequested] = useState(props.requested ?? true);
  return (
    <section
      aria-label="Explorer window"
      data-keyboard-pane-host="true"
      style={props.hidden ? { visibility: "hidden" } : undefined}
      tabIndex={props.routedPane ? undefined : -1}
    >
      {containerDetailElement({
        ...renderContainerDetail({ documentQueries }),
        // A new callback each render, as an inline caller would pass.
        onAutoFocusSearchConsumed: () => {
          props.onConsumed();
          setRequested(false);
        },
        openingFocus: props.openingFocus,
        shouldAutoFocusSearch: requested,
      })}
    </section>
  );
}

function renderOpeningFolder(props: OpeningFolderProps = {}) {
  let consumed = 0;
  const onConsumed = () => {
    consumed += 1;
  };
  const view = render(<OpeningFolder {...props} onConsumed={onConsumed} />);
  // Queried by selector: a hidden window's contents have no accessible name.
  const input = view.container.querySelector<HTMLInputElement>(
    `input[aria-label="${EXPLORER_LABELS.folderSearchInputLabel}"]`,
  );
  const host = view.container.querySelector<HTMLElement>(
    '[data-keyboard-pane-host="true"]',
  );
  if (!input || !host) {
    throw new Error("Expected the folder search box inside its window.");
  }
  return {
    consumed: () => consumed,
    host,
    input,
    rerender: (next: OpeningFolderProps) =>
      view.rerender(<OpeningFolder {...next} onConsumed={onConsumed} />),
  };
}

function focusInNewElement(attributes: Record<string, string> = {}) {
  const container = document.createElement("div");
  for (const [name, value] of Object.entries(attributes)) {
    container.setAttribute(name, value);
  }
  const button = document.createElement("button");
  container.append(button);
  document.body.append(container);
  button.focus();
  return { button, remove: () => container.remove() };
}

// Holds the hook's bounded wait for its window so a test can end it.
function captureOpenFocusWait() {
  const waits: Array<() => void> = [];
  const originalSetTimeout = window.setTimeout.bind(window);
  const spy = spyOn(window, "setTimeout").mockImplementation(((
    handler: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ) => {
    if (
      timeout === OPEN_SEARCH_FOCUS_WAIT_MS &&
      typeof handler === "function"
    ) {
      waits.push(() => handler());
      return 0;
    }
    return originalSetTimeout(handler, timeout, ...args);
  }) as typeof window.setTimeout);
  return { restore: () => spy.mockRestore(), waits };
}

test("an opening Explorer keeps its search focus while the first folder loads", () => {
  const loading = transitionExplorerAutoFocus(
    OPENING_EXPLORER_AUTO_FOCUS_STATE,
    route(true, null),
  );
  expect(loading).toBe(OPENING_EXPLORER_AUTO_FOCUS_STATE);
  // The first folder shown takes the request; it stays while that folder
  // does, as when its window is still hidden.
  const folder = transitionExplorerAutoFocus(loading, route(true, "home"));
  expect(folder).toEqual({ status: "opening", targetId: "home" });
  expect(transitionExplorerAutoFocus(folder, route(true, "home"))).toBe(folder);

  expect(
    transitionExplorerAutoFocus(folder, { target: "search", type: "consume" }),
  ).toEqual({ status: "idle" });
});

test("leaving the first folder before its search box took focus settles the request", () => {
  const folder = transitionExplorerAutoFocus(
    OPENING_EXPLORER_AUTO_FOCUS_STATE,
    route(true, "home"),
  );
  // Another folder, or none: the box that was waiting is gone for good.
  expect(transitionExplorerAutoFocus(folder, route(true, "archive"))).toEqual({
    status: "idle",
  });
  expect(transitionExplorerAutoFocus(folder, route(true, null))).toEqual({
    status: "idle",
  });
});

test("an Explorer that opens on anything but a folder never focuses a later folder's search", () => {
  const openedOnDocument = transitionExplorerAutoFocus(
    OPENING_EXPLORER_AUTO_FOCUS_STATE,
    route(false, "home"),
  );
  expect(openedOnDocument).toEqual({ status: "idle" });
  expect(
    transitionExplorerAutoFocus(openedOnDocument, route(true, "home")),
  ).toEqual({
    status: "idle",
  });

  // An empty or unavailable workspace settles too: a folder made later is
  // reached mid-session, not on opening.
  const empty = transitionExplorerAutoFocus(
    OPENING_EXPLORER_AUTO_FOCUS_STATE,
    route(true, null, true),
  );
  expect(empty).toEqual({ status: "idle" });
  expect(transitionExplorerAutoFocus(empty, route(true, "new"))).toEqual({
    status: "idle",
  });
});

test("the search box and the list each spend only their own focus request", () => {
  expect(
    transitionExplorerAutoFocus(OPENING_EXPLORER_AUTO_FOCUS_STATE, {
      target: "list",
      type: "consume",
    }),
  ).toBe(OPENING_EXPLORER_AUTO_FOCUS_STATE);

  // A keyboard drill-in while the box still waits replaces the request...
  const drillIn = transitionExplorerAutoFocus(
    OPENING_EXPLORER_AUTO_FOCUS_STATE,
    { originId: "home", targetId: "archive", type: "request" },
  );
  expect(drillIn).toEqual({
    originFocus: null,
    originId: "home",
    source: "drill-in",
    status: "awaiting-target",
    targetId: "archive",
  });
  // ...and the box giving up afterwards cannot cancel it.
  expect(
    transitionExplorerAutoFocus(drillIn, { target: "search", type: "consume" }),
  ).toBe(drillIn);
  expect(
    transitionExplorerAutoFocus(drillIn, { target: "list", type: "consume" }),
  ).toEqual({ status: "idle" });
});

test("an external bus handoff waits across loading, transient root, and document views until targetId arrives", () => {
  const external = transitionExplorerAutoFocus(
    OPENING_EXPLORER_AUTO_FOCUS_STATE,
    { targetId: "archive", type: "request-external" },
  );
  expect(external).toEqual({
    originFocus: null,
    source: "external",
    status: "awaiting-target",
    targetId: "archive",
  });

  // Still awaiting while Explorer leaves a document view or transiently shows
  // the default root while the route targets archive.
  expect(
    transitionExplorerAutoFocus(external, {
      inContainerView: false,
      noFolderToShow: false,
      routeTargetId: "archive",
      selectedId: "doc-1",
      type: "sync-route",
    }),
  ).toBe(external);
  expect(
    transitionExplorerAutoFocus(external, {
      inContainerView: true,
      noFolderToShow: false,
      routeTargetId: "archive",
      selectedId: "root",
      type: "sync-route",
    }),
  ).toBe(external);

  // Arriving on archive promotes to ready; leaving archive drops to idle.
  const ready = transitionExplorerAutoFocus(external, {
    inContainerView: true,
    noFolderToShow: false,
    routeTargetId: "archive",
    selectedId: "archive",
    type: "sync-route",
  });
  expect(ready).toEqual({
    originFocus: null,
    status: "ready",
    targetId: "archive",
  });
  expect(
    transitionExplorerAutoFocus(ready, {
      inContainerView: true,
      noFolderToShow: false,
      routeTargetId: "root",
      selectedId: "root",
      type: "sync-route",
    }),
  ).toEqual({ status: "idle" });

  // If the route moves to another folder before archive arrives, settle to idle.
  expect(
    transitionExplorerAutoFocus(external, {
      inContainerView: true,
      noFolderToShow: false,
      routeTargetId: "other",
      selectedId: "other",
      type: "sync-route",
    }),
  ).toEqual({ status: "idle" });
  expect(
    transitionExplorerAutoFocus(external, {
      inContainerView: true,
      noFolderToShow: true,
      routeTargetId: "archive",
      selectedId: null,
      type: "sync-route",
    }),
  ).toEqual({ status: "idle" });
});

test("the folder Explorer opens on focuses its search box once", () => {
  const { consumed, input, rerender } = renderOpeningFolder();

  expect(document.activeElement).toBe(input);
  expect(consumed()).toBe(1);

  act(() => input.blur());
  rerender({});
  expect(document.activeElement).not.toBe(input);
  expect(consumed()).toBe(1);
});

test("a touch-first device opens without raising the on-screen keyboard", () => {
  const matchMedia = spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        addEventListener: () => undefined,
        matches: query === "(pointer: coarse)",
        media: query,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  );
  try {
    const { consumed, input } = renderOpeningFolder();

    expect(document.activeElement).not.toBe(input);
    expect(consumed()).toBe(1);
  } finally {
    matchMedia.mockRestore();
  }
});

test("a folder reached after opening leaves focus where it is", () => {
  const { consumed, input } = renderOpeningFolder({ requested: false });

  expect(document.activeElement).not.toBe(input);
  expect(consumed()).toBe(0);
});

test("opening on a folder never takes focus from a dialog", () => {
  const { remove } = focusInNewElement({ role: "dialog" });
  try {
    const focused = document.activeElement;
    const { consumed, input } = renderOpeningFolder();

    expect(document.activeElement).toBe(focused);
    expect(document.activeElement).not.toBe(input);
    // The request is spent, so the box never grabs focus later.
    expect(consumed()).toBe(1);
  } finally {
    remove();
  }
});

test("focus still where it was as Explorer opened moves to the search box", () => {
  // A nav link or desktop icon that opened Explorer keeps focus meanwhile.
  const { button, remove } = focusInNewElement();
  try {
    const { consumed, input } = renderOpeningFolder({ openingFocus: button });

    expect(document.activeElement).toBe(input);
    expect(consumed()).toBe(1);
  } finally {
    remove();
  }
});

test("focus moved elsewhere since opening stays there unless the window takes focus", () => {
  // Another window, a taskbar button: focus the user moved before the first
  // folder arrived.
  for (const attributes of [{ "data-keyboard-pane-host": "true" }, {}]) {
    const opener = focusInNewElement();
    const { button, remove } = focusInNewElement(attributes);
    const wait = captureOpenFocusWait();
    try {
      const { consumed, input } = renderOpeningFolder({
        openingFocus: opener.button,
      });
      expect(document.activeElement).toBe(button);
      expect(consumed()).toBe(0);

      act(() => wait.waits[0]?.());
      expect(document.activeElement).toBe(button);
      expect(document.activeElement).not.toBe(input);
      expect(consumed()).toBe(1);
    } finally {
      wait.restore();
      cleanup();
      remove();
      opener.remove();
    }
  }
});

test("an opener in another window keeps its focus while Explorer starts up", () => {
  // Focus recorded as Explorer's opener sits in another window's editor,
  // clicked while the workspace was still being set up.
  const { button, remove } = focusInNewElement({
    "data-keyboard-pane-host": "true",
  });
  const wait = captureOpenFocusWait();
  try {
    const { consumed, input } = renderOpeningFolder({ openingFocus: button });
    expect(document.activeElement).toBe(button);
    expect(document.activeElement).not.toBe(input);
    expect(consumed()).toBe(0);
  } finally {
    wait.restore();
    remove();
  }
});

test("the routed shell's pane, which never takes focus, gives the request up at once", () => {
  const { button, remove } = focusInNewElement();
  const wait = captureOpenFocusWait();
  try {
    const { consumed, input } = renderOpeningFolder({ routedPane: true });
    expect(document.activeElement).toBe(button);
    expect(document.activeElement).not.toBe(input);
    expect(wait.waits).toHaveLength(0);
    expect(consumed()).toBe(1);
  } finally {
    wait.restore();
    remove();
  }
});

test("a window still hidden when its folder renders hands its own focus to the search box", () => {
  // Focus sits in the window that opened Explorer, as it does until the new
  // window shows and the window system focuses it.
  const { remove } = focusInNewElement({ "data-keyboard-pane-host": "true" });
  try {
    const { consumed, host, input, rerender } = renderOpeningFolder({
      hidden: true,
    });
    expect(document.activeElement).not.toBe(input);
    expect(consumed()).toBe(0);

    rerender({});
    act(() => host.focus());

    expect(document.activeElement).toBe(input);
    expect(consumed()).toBe(1);
  } finally {
    remove();
  }
});

test("a hidden window that never takes focus gives the request up", () => {
  const wait = captureOpenFocusWait();
  try {
    const { consumed, host, input, rerender } = renderOpeningFolder({
      hidden: true,
    });
    expect(wait.waits).toHaveLength(1);
    act(() => wait.waits[0]?.());
    expect(consumed()).toBe(1);

    // A later click that focuses the window no longer moves focus to the box.
    rerender({});
    act(() => host.focus());
    expect(document.activeElement).toBe(host);
    expect(document.activeElement).not.toBe(input);
  } finally {
    wait.restore();
  }
});

test("an empty, offline or unavailable workspace settles the opening request; a loading one keeps it", () => {
  const states: ReadonlyArray<[ExplorerFolderState, boolean]> = [
    ["loading", true],
    ["syncing", true],
    ["available", true],
    ["empty", false],
    ["offline", false],
    ["unavailable", false],
  ];
  for (const [folderState, keepsRequest] of states) {
    const { result } = renderHook(() =>
      useExplorerDetailAutoFocus({
        folderState,
        inContainerView: true,
        selectedId: null,
      }),
    );
    expect([folderState, result.current.shouldAutoFocusSearch]).toEqual([
      folderState,
      keepsRequest,
    ]);
  }
});
