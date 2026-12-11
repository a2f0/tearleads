import { afterEach, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { useState } from "react";
import { CALENDAR_SWIPE_GESTURE_GAP_MS } from "../model/calendarSwipeMachine";
import { useCalendarSwipeNavigation } from "./useCalendarSwipeNavigation";

afterEach(cleanup);

function SwipeSurface(props: {
  readonly onNext: () => void;
  readonly onPrev: () => void;
  readonly vertical?: boolean;
}) {
  const ref = useCalendarSwipeNavigation<HTMLDivElement>(props);
  return (
    <div ref={ref}>
      <div data-testid="scroller" style={{ overflowY: "auto" }}>
        <button type="button">inner</button>
      </div>
    </div>
  );
}

// happy-dom's WheelEvent ignores modifier keys in its init and stamps its
// own time, so those are defined on the event directly.
function wheel(
  target: Element,
  init: WheelEventInit & { readonly timeStamp: number },
): WheelEvent {
  const {
    altKey = false,
    ctrlKey = false,
    metaKey = false,
    timeStamp,
    ...rest
  } = init;
  const event = new WheelEvent("wheel", {
    bubbles: true,
    cancelable: true,
    ...rest,
  });
  for (const [key, value] of Object.entries({ altKey, ctrlKey, metaKey })) {
    Object.defineProperty(event, key, { value });
  }
  Object.defineProperty(event, "timeStamp", { value: timeStamp });
  target.dispatchEvent(event);
  return event;
}

function renderSurface(vertical = false) {
  const calls: string[] = [];
  const view = render(
    <SwipeSurface
      onNext={() => calls.push("next")}
      onPrev={() => calls.push("prev")}
      vertical={vertical}
    />,
  );
  const inner = view.getByRole("button", { name: "inner" });
  const scroller = view.getByTestId("scroller");
  return { calls, inner, scroller };
}

/** Gives `element` 300 px of content in a 100 px box, scrolled to `top`. */
function overflow(element: HTMLElement, top: number): void {
  Object.defineProperty(element, "scrollHeight", { value: 300 });
  Object.defineProperty(element, "clientHeight", { value: 100 });
  element.scrollTop = top;
}

test("a horizontal swipe over a child steps once and cancels the browser swipe", () => {
  const { calls, inner } = renderSurface();
  const events = [0, 16, 32, 48, 64].map((timeStamp) =>
    wheel(inner, { deltaX: 30, timeStamp }),
  );
  expect(calls).toEqual(["next"]);
  expect(events.every((event) => event.defaultPrevented)).toBe(true);

  const later = 64 + CALENDAR_SWIPE_GESTURE_GAP_MS + 1;
  wheel(inner, { deltaX: -30, timeStamp: later });
  wheel(inner, { deltaX: -30, timeStamp: later + 16 });
  expect(calls).toEqual(["next", "prev"]);
});

test("vertical scrolls, pinch-zoom, and modified wheels pass through untouched", () => {
  const { calls, inner } = renderSurface();
  const scroll = wheel(inner, { deltaY: 120, timeStamp: 0 });
  const modified = (["altKey", "ctrlKey", "metaKey"] as const).map(
    (key, index) =>
      wheel(inner, { deltaX: 200, [key]: true, timeStamp: 1000 * (index + 1) }),
  );
  expect(calls).toEqual([]);
  expect(scroll.defaultPrevented).toBe(false);
  expect(modified.some((event) => event.defaultPrevented)).toBe(false);
});

test("a wheel an inner element already handled does not step", () => {
  const { calls, inner } = renderSurface();
  inner.addEventListener("wheel", (event) => event.preventDefault());
  wheel(inner, { deltaX: 200, timeStamp: 0 });
  expect(calls).toEqual([]);
});

test("line-mode horizontal wheels navigate", () => {
  const { calls, inner } = renderSurface();
  wheel(inner, {
    deltaMode: WheelEvent.DOM_DELTA_LINE,
    deltaX: -4,
    timeStamp: 0,
  });
  expect(calls).toEqual(["prev"]);
});

test("with vertical, each mouse-wheel notch steps once and is cancelled", () => {
  const { calls, inner } = renderSurface(true);
  const gap = CALENDAR_SWIPE_GESTURE_GAP_MS + 1;
  const notches = [
    wheel(inner, { deltaY: 4, timeStamp: 0 }),
    wheel(inner, { deltaY: 4, timeStamp: gap }),
    wheel(inner, { deltaY: -4, timeStamp: 2 * gap }),
  ];
  expect(calls).toEqual(["next", "next", "prev"]);
  expect(notches.every((event) => event.defaultPrevented)).toBe(true);

  // A trackpad's momentum after a vertical step is spent and held back.
  const momentum = wheel(inner, { deltaY: -20, timeStamp: 2 * gap + 16 });
  expect(calls).toEqual(["next", "next", "prev"]);
  expect(momentum.defaultPrevented).toBe(true);
});

test("with vertical, a grid that can still scroll that way scrolls instead", () => {
  const { calls, inner, scroller } = renderSurface(true);
  overflow(scroller, 100);
  const down = wheel(inner, { deltaY: 40, timeStamp: 0 });
  const up = wheel(inner, {
    deltaY: -40,
    timeStamp: CALENDAR_SWIPE_GESTURE_GAP_MS + 1,
  });
  expect(calls).toEqual([]);
  expect(down.defaultPrevented).toBe(false);
  expect(up.defaultPrevented).toBe(false);
});

test("with vertical, wheeling past the grid's end shows the new period from the end it entered", () => {
  const { calls, inner, scroller } = renderSurface(true);
  overflow(scroller, 200);
  wheel(inner, { deltaY: 40, timeStamp: 0 });
  expect(calls).toEqual(["next"]);
  expect(scroller.scrollTop).toBe(0);

  wheel(inner, { deltaY: -40, timeStamp: CALENDAR_SWIPE_GESTURE_GAP_MS + 1 });
  expect(calls).toEqual(["next", "prev"]);
  expect(scroller.scrollTop).toBe(200);
});

// The scroller's content height follows its rendered period, as a month
// whose last row overflows further than another's does.
function GrowingSurface(props: { readonly initialRows: number }) {
  const [rows, setRows] = useState(props.initialRows);
  const ref = useCalendarSwipeNavigation<HTMLDivElement>({
    onNext: () => setRows((count) => count - 1),
    onPrev: () => setRows((count) => count + 1),
    vertical: true,
  });
  return (
    <div ref={ref}>
      <div
        data-rows={rows}
        data-testid="scroller"
        style={{ overflowY: "auto" }}
      >
        <button type="button">inner</button>
      </div>
    </div>
  );
}

// From a period that fills its box exactly, as well as from one that
// overflows less than the period it steps back into.
for (const initialRows of [1, 3]) {
  test(`with vertical, stepping back from ${initialRows} rows lands at the bottom of the period it rendered`, () => {
    const view = render(<GrowingSurface initialRows={initialRows} />);
    const scroller = view.getByTestId("scroller");
    Object.defineProperty(scroller, "scrollHeight", {
      get: () => Number(scroller.getAttribute("data-rows")) * 100,
    });
    Object.defineProperty(scroller, "clientHeight", { value: 100 });
    act(() => {
      wheel(view.getByRole("button", { name: "inner" }), {
        deltaY: -40,
        timeStamp: 0,
      });
    });
    expect(scroller.getAttribute("data-rows")).toBe(String(initialRows + 1));
    expect(scroller.scrollTop).toBe(initialRows * 100);
  });
}
