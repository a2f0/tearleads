import { afterEach, describe, expect, test } from "bun:test";
import type { DocumentRow } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { DocumentRowPlace } from "../shared/DocumentRowPlace";
import { CalendarDocumentEventsSection } from "./CalendarDocumentEventsSection";
import { CalendarEventRowDetail } from "./CalendarEventRowDetail";
import { initialCalendarDocumentViewState } from "./calendarDocumentMachine";

afterEach(() => cleanup());

const SAMPLE_ROW: DocumentRow = {
  createdAt: "2026-07-16T08:30:00.000Z",
  createdBy: "alice",
  createdByPeer: "100",
  fieldEditors: {
    location: "200",
    startDate: "100",
    title: "200",
  },
  fields: {
    allDay: "true",
    endDate: "2026-07-20",
    endTime: "",
    exdates: "",
    location: "Patio",
    notes: "Bring salad",
    repeat: "",
    repeatInterval: "1",
    repeatUntil: "",
    startDate: "2026-07-20",
    startTime: "",
    title: "Team Lunch",
  },
  id: "ev-1",
  updatedAt: "2026-07-17T09:45:00.000Z",
  updatedBy: "bob",
  updatedByPeer: "200",
};

const SAMPLE_EVENT = {
  allDay: true,
  endDate: "2026-07-20",
  endTime: "",
  exdates: [] as ReadonlyArray<string>,
  id: "ev-1",
  location: "Patio",
  notes: "Bring salad",
  repeat: "" as const,
  repeatInterval: 1,
  repeatUntil: "",
  startDate: "2026-07-20",
  startTime: "",
  timeZone: "",
  title: "Team Lunch",
};

describe("Calendar event verified row attribution & detail", () => {
  test("renders verified row writer byline and opens DocumentRowDetail with cell writers", () => {
    const resolveRowWriter = (peer: string | null) => {
      if (peer === "100") return { status: "proven" as const, userId: "alice" };
      if (peer === "200") return { status: "proven" as const, userId: "bob" };
      return { status: "unproven" as const };
    };
    const openedRowIds: string[] = [];

    const view = render(
      <DocumentRowPlace>
        <CalendarDocumentEventsSection
          canWrite={false}
          colorCssVar="var(--calendar-color-blue)"
          currentAuthorId="alice"
          dispatch={() => undefined}
          events={[SAMPLE_EVENT]}
          nextRequestId={() => 1}
          onOpenRow={(rowId) => {
            openedRowIds.push(rowId);
          }}
          onSaveEdit={async () => true}
          ready
          resolveRowWriter={resolveRowWriter}
          rowById={new Map([[SAMPLE_ROW.id, SAMPLE_ROW]])}
          today="2026-07-18"
          view={initialCalendarDocumentViewState(false)}
        />
        <CalendarEventRowDetail
          currentAuthorId="alice"
          event={SAMPLE_EVENT}
          resolveRowWriter={resolveRowWriter}
          row={SAMPLE_ROW}
        />
      </DocumentRowPlace>,
    );

    const list = view.getByRole("list", { name: "Calendar events" });
    expect(list.textContent).toContain("Updated 2026-07-17 09:45 by bob");
    fireEvent.click(
      within(list).getByRole("button", { name: "Details for Team Lunch" }),
    );
    expect(openedRowIds).toEqual(["ev-1"]);

    const detail = view.getByRole("region", { name: "Team Lunch" });
    expect(detail.textContent).toContain("set by bob");
    expect(detail.textContent).toContain("set by you");
    expect(detail.textContent).toContain("2026-07-16 08:30 by you");
    expect(detail.textContent).toContain("2026-07-17 09:45 by bob");
  });

  test("omits Repeat writer when repeat and repeatInterval have different editors, and shows it when both agree", () => {
    const resolveRowWriter = (peer: string | null) => {
      if (peer === "100") return { status: "proven" as const, userId: "alice" };
      if (peer === "200") return { status: "proven" as const, userId: "bob" };
      return { status: "unproven" as const };
    };
    const recurringEvent = {
      ...SAMPLE_EVENT,
      repeat: "weekly" as const,
      repeatInterval: 2,
    };

    const splitRow: DocumentRow = {
      ...SAMPLE_ROW,
      fieldEditors: {
        ...SAMPLE_ROW.fieldEditors,
        repeat: "100",
        repeatInterval: "200",
      },
      fields: {
        ...SAMPLE_ROW.fields,
        repeat: "weekly",
        repeatInterval: "2",
      },
    };
    const splitView = render(
      <DocumentRowPlace>
        <CalendarEventRowDetail
          currentAuthorId="carol"
          event={recurringEvent}
          resolveRowWriter={resolveRowWriter}
          row={splitRow}
        />
      </DocumentRowPlace>,
    );
    const splitRepeatRow = splitView.getByText("Every 2 weeks").closest("div");
    expect(splitRepeatRow?.textContent).not.toContain("set by alice");
    expect(splitRepeatRow?.textContent).not.toContain("set by bob");
    splitView.unmount();

    const agreedRow: DocumentRow = {
      ...splitRow,
      fieldEditors: {
        ...splitRow.fieldEditors,
        repeat: "200",
        repeatInterval: "200",
      },
    };
    const agreedView = render(
      <DocumentRowPlace>
        <CalendarEventRowDetail
          currentAuthorId="carol"
          event={recurringEvent}
          resolveRowWriter={resolveRowWriter}
          row={agreedRow}
        />
      </DocumentRowPlace>,
    );
    const agreedRepeatRow = agreedView
      .getByText("Every 2 weeks")
      .closest("div");
    expect(agreedRepeatRow?.textContent).toContain("set by bob");
  });
});
