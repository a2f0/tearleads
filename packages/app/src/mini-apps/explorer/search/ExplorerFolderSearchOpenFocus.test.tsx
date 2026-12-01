import { afterEach, expect, spyOn, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { useState } from "react";
import {
  containerDetailElement,
  createDeferredDocumentQueries,
  renderContainerDetail,
} from "../../../../test/helpers/explorer/containerDetailFixtures";
import {
  type ExplorerAutoFocusEvent,
  OPENING_EXPLORER_AUTO_FOCUS_STATE,
  transitionExplorerAutoFocus,
} from "../detail/explorerAutoFocusMachine";
import { EXPLORER_LABELS } from "../labels";
import { OPEN_SEARCH_FOCUS_WAIT_MS } from "./useExplorerOpenSearchFocus";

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
function OpeningFolder(props: {
  hidden?: boolean;
  onConsumed: () => void;
  requested?: boolean;
}) {
  const [requested, setRequested] = useState(props.requested ?? true);
  return (
    <section
      aria-label="Explorer window"
      data-keyboard-pane-host="true"
      style={props.hidden ? { visibility: "hidden" } : undefined}
      tabIndex={-1}
    >
      {containerDetailElement({
        ...renderContainerDetail({ documentQueries }),
        // A new callback each render, as an inline caller would pass.
        onAutoFocusSearchConsumed: () => {
          props.onConsumed();
          setRequested(false);
        },
        shouldAutoFocusSearch: requested,
      })}
    </section>
  );
}

function renderOpeningFolder(
  props: { hidden?: boolean; requested?: boolean } = {},
) {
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
    rerender: (next: { hidden?: boolean }) =>
      view.rerender(<OpeningFolder {...next} onConsumed={onConsumed} />),
  };
}

function focusInNewElement(attributes: Record<string, string>): () => void {
  const container = document.createElement("div");
  for (const [name, value] of Object.entries(attributes)) {
    container.setAttribute(name, value);
  }
  const button = document.createElement("button");
  container.append(button);
  document.body.append(container);
  button.focus();
  return () => container.remove();
}

test("an opening Explorer keeps its search focus while the first folder loads", () => {
  const loading = transitionExplorerAutoFocus(
    OPENING_EXPLORER_AUTO_FOCUS_STATE,
    route(true, null),
  );
  expect(loading).toBe(OPENING_EXPLORER_AUTO_FOCUS_STATE);
  // Folders still arriving from a first sync keep the request too.
  const folder = transitionExplorerAutoFocus(loading, route(true, "home"));
  expect(folder).toBe(OPENING_EXPLORER_AUTO_FOCUS_STATE);

  expect(
    transitionExplorerAutoFocus(folder, { target: "search", type: "consume" }),
  ).toEqual({ status: "idle" });
});

test("an Explorer that opens on anything but a folder never focuses a later folder's search", () => {
  const document = transitionExplorerAutoFocus(
    OPENING_EXPLORER_AUTO_FOCUS_STATE,
    route(false, "home"),
  );
  expect(document).toEqual({ status: "idle" });
  expect(transitionExplorerAutoFocus(document, route(true, "home"))).toEqual({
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
    originId: "home",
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

test("the folder Explorer opens on focuses its search box once", () => {
  const { consumed, input, rerender } = renderOpeningFolder();

  expect(document.activeElement).toBe(input);
  expect(consumed()).toBe(1);

  act(() => input.blur());
  rerender({});
  expect(document.activeElement).not.toBe(input);
  expect(consumed()).toBe(1);
});

test("a folder reached after opening leaves focus where it is", () => {
  const { consumed, input } = renderOpeningFolder({ requested: false });

  expect(document.activeElement).not.toBe(input);
  expect(consumed()).toBe(0);
});

test("opening on a folder never takes focus from a dialog or another window", () => {
  for (const attributes of [
    { role: "dialog" },
    { "data-keyboard-pane-host": "true" },
  ]) {
    const remove = focusInNewElement(attributes);
    try {
      const focused = document.activeElement;
      const { consumed, input } = renderOpeningFolder();

      expect(document.activeElement).toBe(focused);
      expect(document.activeElement).not.toBe(input);
      // The request is still spent, so the box never grabs focus later.
      expect(consumed()).toBe(1);
    } finally {
      cleanup();
      remove();
    }
  }
});

test("a window still hidden when its folder renders hands its own focus to the search box", () => {
  // Focus sits in the window that opened Explorer, as it does until the new
  // window shows and the window system focuses it.
  const remove = focusInNewElement({ "data-keyboard-pane-host": "true" });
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
  const waits: Array<() => void> = [];
  const originalSetTimeout = window.setTimeout.bind(window);
  const setTimeoutSpy = spyOn(window, "setTimeout").mockImplementation(((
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
  try {
    const { consumed, host, input, rerender } = renderOpeningFolder({
      hidden: true,
    });
    expect(waits).toHaveLength(1);
    act(() => waits[0]?.());
    expect(consumed()).toBe(1);

    // A later click that focuses the window no longer moves focus to the box.
    rerender({});
    act(() => host.focus());
    expect(document.activeElement).toBe(host);
    expect(document.activeElement).not.toBe(input);
  } finally {
    setTimeoutSpy.mockRestore();
  }
});
