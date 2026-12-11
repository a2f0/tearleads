import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { CALENDAR_SWIPE_GESTURE_GAP_MS } from "../model/calendarSwipeMachine";
import { CalendarMonthView } from "./CalendarMonthView";
import { CalendarTimeGrid } from "./CalendarTimeGrid";

afterEach(cleanup);

const DAY = "2026-12-10";

function gridProps(calls: string[]) {
  return {
    canCreateEvent: true,
    entriesByDay: new Map(),
    onDateContextMenu: () => {},
    onNext: () => calls.push("next"),
    onOpenEntry: () => {},
    onPrev: () => calls.push("prev"),
    todayIso: DAY,
  };
}

/** Wheels `region` vertically twice, a gesture apart, down then up. */
function wheelDownThenUp(region: HTMLElement): WheelEvent[] {
  return [100, -100].map((deltaY, index) => {
    const event = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY,
    });
    Object.defineProperty(event, "timeStamp", {
      value: index * (CALENDAR_SWIPE_GESTURE_GAP_MS + 1),
    });
    fireEvent(region, event);
    return event;
  });
}

test("a mouse wheel steps the month grid a month per notch", () => {
  const calls: string[] = [];
  const view = render(
    <CalendarMonthView
      {...gridProps(calls)}
      anchorDate={DAY}
      onCreateAtDate={() => {}}
      onOpenDay={() => {}}
      weekStartsOn={0}
    />,
  );
  const wheels = wheelDownThenUp(
    view.getByRole("region", { name: "Month grid" }),
  );
  expect(calls).toEqual(["next", "prev"]);
  expect(wheels.every((event) => event.defaultPrevented)).toBe(true);
});

test("a mouse wheel scrolls the time grid's hours instead of stepping", () => {
  const calls: string[] = [];
  const view = render(
    <CalendarTimeGrid
      {...gridProps(calls)}
      days={[DAY]}
      label="Day grid"
      onCreateAtSlot={() => {}}
    />,
  );
  const wheels = wheelDownThenUp(
    view.getByRole("region", { name: "Day grid" }),
  );
  expect(calls).toEqual([]);
  expect(wheels.some((event) => event.defaultPrevented)).toBe(false);
});
