import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { CALENDAR_LABELS } from "../labels";
import { CalendarSidebar } from "./CalendarSidebar";

afterEach(cleanup);

test("the week starts on the day that is pressed, and can be changed", () => {
  const chosen: number[] = [];
  const view = render(
    <CalendarSidebar
      anchorDate="2026-06-10"
      canCreateCalendar={false}
      canImportIcs={false}
      hiddenCalendarSet={new Set()}
      myCalendars={[]}
      onCreateCalendar={() => undefined}
      onDateContextMenu={() => undefined}
      onEditCalendar={() => undefined}
      onImportIcs={() => undefined}
      onSelectDate={() => undefined}
      onSetWeekStartsOn={(day) => chosen.push(day)}
      onToggleCalendar={() => undefined}
      onToggleOverlay={() => undefined}
      overlays={{ birthday: false, expiration: false, todo_due: false }}
      sharedCalendars={[]}
      todayIso="2026-06-10"
      weekStartsOn={0}
    />,
  );
  const sunday = view.getByRole("button", {
    name: CALENDAR_LABELS.weekStartSunday,
  });

  expect(sunday.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(
    view.getByRole("button", { name: CALENDAR_LABELS.weekStartMonday }),
  );
  fireEvent.click(sunday);
  expect(chosen).toEqual([1, 0]);
});
