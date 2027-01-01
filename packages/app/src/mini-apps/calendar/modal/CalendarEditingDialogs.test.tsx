import { afterEach, expect, spyOn, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import {
  makeCalendarItem,
  makeCalendarSource,
} from "../../../../test/helpers/calendar/calendarRows";
import * as calendarDocument from "../../../document-types/calendar/useCalendarDocument";
import { LogProvider } from "../../../providers/logging/LogProvider";
import * as documents from "../../../stores/documents/DocumentsProvider";
import type { CalendarModalState } from "../model/calendarModalMachine";
import { CalendarEventModalHost } from "./CalendarEventModal";
import { CalendarManageModalHost } from "./CalendarManageModal";

const restorers: Array<() => void> = [];

afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) restore();
});

const source = makeCalendarSource({ containerId: "folder-1" });
const event = {
  ...makeCalendarItem({ repeat: "daily", rowId: "event-1" }),
  endTime: "",
  id: "event-1",
  repeatUntil: "",
  startTime: "",
  timeZone: "",
};

/** Opens a dialog of the calendar above, whose document holds the event above. */
function renderDialog(modal: CalendarModalState) {
  const document = { canWrite: true, ready: true };
  const provider = spyOn(documents, "DocumentsProvider").mockImplementation(
    (props) => <>{props.children}</>,
  );
  const useDocument = spyOn(documents, "useDocument").mockReturnValue(
    document as ReturnType<typeof documents.useDocument>,
  );
  const useCalendar = spyOn(
    calendarDocument,
    "useCalendarDocument",
  ).mockReturnValue({
    ...document,
    events: [event],
    fields: {
      calendarName: "Personal",
      color: "blue",
      description: "",
      timeZone: "",
    },
  } as unknown as ReturnType<typeof calendarDocument.useCalendarDocument>);
  restorers.push(
    () => provider.mockRestore(),
    () => useDocument.mockRestore(),
    () => useCalendar.mockRestore(),
  );

  const log: unknown[] = [];
  const shared = {
    dispatchModal: (change: unknown) => log.push(change),
    modal,
    nextModalOpId: () => 1,
    onOpenInExplorer: (...place: string[]) => log.push(place),
  };
  const view = render(
    <LogProvider>
      <CalendarEventModalHost
        {...shared}
        hiddenCalendarSet={new Set()}
        onRevealCalendar={() => undefined}
        writableCalendars={[source]}
      />
      <CalendarManageModalHost
        {...shared}
        defaultFolderId={null}
        folderOptions={[]}
      />
    </LogProvider>,
  );
  return { log, view };
}

const editingEvent = {
  item: makeCalendarItem({ repeat: "daily", rowId: "event-1" }),
  occurrenceDate: "2026-06-12",
  source,
  status: "editing-event",
} as const;

test.each([
  {
    name: "Edit Event",
    state: (phase: "form" | "saving"): CalendarModalState => ({
      ...editingEvent,
      phase: phase === "form" ? { status: phase } : { opId: 1, status: phase },
    }),
  },
  {
    name: "Edit Calendar",
    state: (phase: "form" | "saving"): CalendarModalState => ({
      phase: phase === "form" ? { status: phase } : { opId: 1, status: phase },
      source,
      status: "editing-calendar",
    }),
  },
])(
  "$name closes to open the calendar in Explorer, but not while it saves",
  async ({ name, state }) => {
    const { log, view } = renderDialog(state("form"));
    expect(view.getByRole("dialog", { name })).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Open in Explorer" }));
    await waitFor(() =>
      expect(log).toEqual([{ type: "close" }, ["folder-1", "cal-1"]]),
    );

    cleanup();
    const saving = renderDialog(state("saving"));
    const button = saving.view.getByRole("button", {
      name: "Open in Explorer",
    });
    expect(button).toHaveProperty("disabled", true);
  },
);

test("deleting a repeating event asks how much of it to delete", () => {
  const { view } = renderDialog({
    ...editingEvent,
    phase: { status: "confirming-delete" },
  });
  expect(
    view.getByRole("dialog", { name: "Delete recurring event?" }),
  ).toBeTruthy();
});
