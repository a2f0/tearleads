import { afterEach, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { CALENDAR_SWIPE_GESTURE_GAP_MS } from "../model/calendarSwipeMachine";
import { useCalendarSwipeNavigation } from "./useCalendarSwipeNavigation";

afterEach(cleanup);

function SwipeSurface(props: {
  readonly onNext: () => void;
  readonly onPrev: () => void;
}) {
  const ref = useCalendarSwipeNavigation<HTMLDivElement>(props);
  return (
    <div ref={ref}>
      <button type="button">inner</button>
    </div>
  );
}

// happy-dom's WheelEvent ignores ctrlKey in its init and stamps its own
// time, so both are defined on the event directly.
function wheel(
  target: Element,
  init: WheelEventInit & { readonly timeStamp: number },
): WheelEvent {
  const { ctrlKey = false, timeStamp, ...rest } = init;
  const event = new WheelEvent("wheel", {
    bubbles: true,
    cancelable: true,
    ...rest,
  });
  Object.defineProperty(event, "ctrlKey", { value: ctrlKey });
  Object.defineProperty(event, "timeStamp", { value: timeStamp });
  target.dispatchEvent(event);
  return event;
}

function renderSurface() {
  const calls: string[] = [];
  const view = render(
    <SwipeSurface
      onNext={() => calls.push("next")}
      onPrev={() => calls.push("prev")}
    />,
  );
  const inner = view.getByRole("button", { name: "inner" });
  return { calls, inner };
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

test("vertical scrolls and pinch-zoom pass through untouched", () => {
  const { calls, inner } = renderSurface();
  const scroll = wheel(inner, { deltaY: 120, timeStamp: 0 });
  const pinch = wheel(inner, {
    ctrlKey: true,
    deltaX: 200,
    timeStamp: 1000,
  });
  expect(calls).toEqual([]);
  expect(scroll.defaultPrevented).toBe(false);
  expect(pinch.defaultPrevented).toBe(false);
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
