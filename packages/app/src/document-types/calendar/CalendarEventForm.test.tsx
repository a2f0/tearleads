import { afterEach, describe, expect, test } from "bun:test";
import {
  type CalendarEventDraft,
  createEmptyCalendarEventDraft,
  diffCalendarEventRowFields,
} from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { CalendarDeleteDialog } from "./CalendarDocumentParts";
import { CalendarEventForm } from "./CalendarEventForm";

afterEach(cleanup);

describe("CalendarEventForm", () => {
  test("preserves the open-time baseline so concurrent peer edits to untouched fields are not reverted", async () => {
    const initial: CalendarEventDraft = {
      ...createEmptyCalendarEventDraft("2027-04-01"),
      location: "Room 1",
      title: "Planning",
    };
    let capturedPatch: Record<string, string> | null = null;
    const onSubmit = (
      draft: CalendarEventDraft,
      baseline: CalendarEventDraft,
    ) => {
      capturedPatch = diffCalendarEventRowFields(baseline, draft);
      return true;
    };

    const view = render(
      <CalendarEventForm
        initialDraft={initial}
        onCancel={() => undefined}
        onSubmit={onSubmit}
        submitLabel="Save Event"
      />,
    );

    // Peer concurrently updates location while the user edits the title.
    view.rerender(
      <CalendarEventForm
        initialDraft={{ ...initial, location: "Room 2 (peer edit)" }}
        onCancel={() => undefined}
        onSubmit={onSubmit}
        submitLabel="Save Event"
      />,
    );

    fireEvent.change(view.getByLabelText("Event Title"), {
      target: { value: "Q2 Planning" },
    });
    fireEvent.click(view.getByRole("button", { name: "Save Event" }));

    await waitFor(() =>
      expect(capturedPatch).toEqual({ title: "Q2 Planning" }),
    );
  });

  test("validates repeat interval (clearable and bounded) and repeat-until dates", async () => {
    let submitted: CalendarEventDraft | null = null;
    const view = render(
      <CalendarEventForm
        initialDraft={{
          ...createEmptyCalendarEventDraft("2027-04-01"),
          title: "Trash Pickup",
        }}
        onCancel={() => undefined}
        onSubmit={(draft) => {
          submitted = draft;
          return true;
        }}
        submitLabel="Save Event"
      />,
    );

    fireEvent.change(view.getByLabelText("Repeat"), {
      target: { value: "weekly" },
    });
    const everyInput = view.getByLabelText("Every");
    if (!(everyInput instanceof HTMLInputElement)) {
      throw new Error("Expected repeat interval input.");
    }

    // Field can be cleared without snapping back to "1".
    fireEvent.change(everyInput, { target: { value: "" } });
    expect(everyInput.value).toBe("");
    fireEvent.click(view.getByRole("button", { name: "Save Event" }));
    expect(view.getByRole("alert").textContent).toBe(
      "Repeat interval must be a whole number between 1 and 999.",
    );

    // Values above 999 are rejected instead of silently clamped.
    fireEvent.change(everyInput, { target: { value: "5000" } });
    fireEvent.click(view.getByRole("button", { name: "Save Event" }));
    expect(view.getByRole("alert").textContent).toBe(
      "Repeat interval must be a whole number between 1 and 999.",
    );

    // Repeat-until before start date is rejected.
    fireEvent.change(everyInput, { target: { value: "2" } });
    fireEvent.change(view.getByLabelText("Repeat Until"), {
      target: { value: "2027-03-01" },
    });
    fireEvent.click(view.getByRole("button", { name: "Save Event" }));
    expect(view.getByRole("alert").textContent).toBe(
      "Repeat-until date must be on or after the start date.",
    );

    // Valid repeat interval and repeat-until succeed.
    fireEvent.change(view.getByLabelText("Repeat Until"), {
      target: { value: "2027-06-30" },
    });
    fireEvent.click(view.getByRole("button", { name: "Save Event" }));
    await waitFor(() =>
      expect(submitted).toEqual(
        expect.objectContaining({
          repeat: "weekly",
          repeatInterval: 2,
          repeatUntil: "2027-06-30",
        }),
      ),
    );
  });

  test("surfaces failed saves through the alert region and keeps the form open", async () => {
    const view = render(
      <CalendarEventForm
        initialDraft={{
          ...createEmptyCalendarEventDraft("2027-04-01"),
          title: "Offline Edit",
        }}
        onCancel={() => undefined}
        onSubmit={async () => false}
        submitLabel="Save Event"
      />,
    );

    fireEvent.click(view.getByRole("button", { name: "Save Event" }));
    const alert = await view.findByRole("alert");
    expect(alert.textContent).toBe("Could not save event. Please try again.");
    expect(view.getByRole("button", { name: "Save Event" })).toBeTruthy();
  });

  test("CalendarDeleteDialog ignores Escape while deleting and surfaces failed deletes", async () => {
    let cancelCalls = 0;
    const pending = Promise.withResolvers<boolean>();
    const view = render(
      <CalendarDeleteDialog
        eventTitle="Dentist"
        onCancel={() => {
          cancelCalls += 1;
        }}
        onConfirm={() => pending.promise}
      />,
    );

    fireEvent.click(view.getByRole("button", { name: "Delete" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(cancelCalls).toBe(0);

    pending.resolve(false);
    const alert = await view.findByRole("alert");
    expect(alert.textContent).toBe("Could not delete event. Please try again.");

    // Once settled, Escape cancels cleanly again.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(cancelCalls).toBe(1);
  });

  test("shifts end date to preserve duration when start date changes and handles empty or invalid end dates", () => {
    const view = render(
      <CalendarEventForm
        initialDraft={{
          ...createEmptyCalendarEventDraft("2027-04-01"),
          endDate: "2027-04-04",
          title: "Conference",
        }}
        onCancel={() => undefined}
        onSubmit={() => true}
        submitLabel="Save Event"
      />,
    );

    const startInput = view.getByLabelText("Start Date");
    const endInput = view.getByLabelText("End Date");
    if (
      !(startInput instanceof HTMLInputElement) ||
      !(endInput instanceof HTMLInputElement)
    ) {
      throw new Error("Expected date inputs.");
    }

    // 3-day duration is preserved when start shifts forward and backward.
    fireEvent.change(startInput, { target: { value: "2027-04-10" } });
    expect(endInput.value).toBe("2027-04-13");
    fireEvent.change(startInput, { target: { value: "2027-04-02" } });
    expect(endInput.value).toBe("2027-04-05");

    // Empty end date falls back to the new start date.
    fireEvent.change(endInput, { target: { value: "" } });
    fireEvent.change(startInput, { target: { value: "2027-05-01" } });
    expect(endInput.value).toBe("2027-05-01");

    // When end date is before the existing start date, shifting start past it
    // clamps end date to the new start date, while shifting start earlier keeps
    // the later end date.
    fireEvent.change(endInput, { target: { value: "2027-04-20" } });
    fireEvent.change(startInput, { target: { value: "2027-04-15" } });
    expect(endInput.value).toBe("2027-04-20");
    fireEvent.change(endInput, { target: { value: "2027-04-10" } });
    fireEvent.change(startInput, { target: { value: "2027-04-25" } });
    expect(endInput.value).toBe("2027-04-25");
  });
});
