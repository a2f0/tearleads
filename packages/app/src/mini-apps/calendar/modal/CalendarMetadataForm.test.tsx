import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { LogProvider } from "../../../providers/logging/LogProvider";
import type { CalendarModalEvent } from "../model/calendarModalMachine";
import { CalendarMetadataForm } from "./CalendarMetadataForm";

afterEach(cleanup);

function makeOpIdGenerator() {
  let id = 0;
  return () => {
    id += 1;
    return id;
  };
}

describe("CalendarMetadataForm", () => {
  test("validates name and IANA time zone and closes without writing on empty edit patch", async () => {
    const dispatched: CalendarModalEvent[] = [];
    const savedPatches: Array<Record<string, string>> = [];

    const view = render(
      <LogProvider>
        <CalendarMetadataForm
          dispatchModal={(event) => dispatched.push(event)}
          initialDraft={{
            calendarName: "Work",
            color: "blue",
            description: "",
            timeZone: "",
          }}
          isCreate={false}
          nextModalOpId={makeOpIdGenerator()}
          phase={{ status: "form" }}
          submitLabel="Save Calendar"
          title="Edit Calendar"
          writer={{
            canWrite: true,
            ready: true,
            savePatch: async (patch) => {
              savedPatches.push(patch);
            },
          }}
        />
      </LogProvider>,
    );

    // Submitting unmodified edit fields closes without calling savePatch.
    fireEvent.click(view.getByRole("button", { name: "Save Calendar" }));
    expect(savedPatches).toEqual([]);
    expect(dispatched).toEqual([{ type: "close" }]);

    // Blank calendar name is rejected.
    const nameInput = view.getByLabelText("Calendar Name");
    fireEvent.change(nameInput, { target: { value: "   " } });
    fireEvent.click(view.getByRole("button", { name: "Save Calendar" }));
    expect(view.getByRole("alert").textContent).toBe("Enter a calendar name.");

    // Invalid IANA time zone is rejected.
    fireEvent.change(nameInput, { target: { value: "Work" } });
    const tzInput = view.getByLabelText("Time Zone");
    fireEvent.change(tzInput, { target: { value: "Mars/Olympus" } });
    fireEvent.click(view.getByRole("button", { name: "Save Calendar" }));
    expect(view.getByRole("alert").textContent).toBe(
      "Enter a valid IANA time zone (for example America/New_York).",
    );

    // Valid IANA time zone patches only the changed field and dispatches
    // opId-tagged begin-save + save-succeeded.
    dispatched.length = 0;
    fireEvent.change(tzInput, { target: { value: "America/New_York" } });
    fireEvent.click(view.getByRole("button", { name: "Save Calendar" }));
    await waitFor(() =>
      expect(dispatched).toEqual([
        { opId: 1, type: "begin-save" },
        { opId: 1, type: "save-succeeded" },
      ]),
    );
    expect(savedPatches).toEqual([{ timeZone: "America/New_York" }]);
  });

  test("surfaces save failure and still dispatches opId completion if unmounted mid-save", async () => {
    const dispatched: CalendarModalEvent[] = [];
    const firstSave = Promise.withResolvers<void>();
    const view = render(
      <LogProvider>
        <CalendarMetadataForm
          dispatchModal={(event) => dispatched.push(event)}
          initialDraft={{
            calendarName: "Work",
            color: "blue",
            description: "",
            timeZone: "",
          }}
          isCreate={false}
          nextModalOpId={makeOpIdGenerator()}
          phase={{ status: "form" }}
          submitLabel="Save Calendar"
          title="Edit Calendar"
          writer={{
            canWrite: true,
            ready: true,
            savePatch: () => firstSave.promise,
          }}
        />
      </LogProvider>,
    );

    fireEvent.change(view.getByLabelText("Calendar Name"), {
      target: { value: "Team" },
    });
    fireEvent.click(view.getByRole("button", { name: "Save Calendar" }));
    expect(dispatched).toEqual([{ opId: 1, type: "begin-save" }]);

    firstSave.reject(new Error("write failed"));
    const alert = await view.findByRole("alert");
    expect(alert.textContent).toBe(
      "Could not save calendar. Please try again.",
    );
    expect(dispatched).toEqual([
      { opId: 1, type: "begin-save" },
      { opId: 1, type: "save-failed" },
    ]);

    // If the form unmounts while a save is in flight (e.g. document.ready drops),
    // the opId completion still dispatches so the modal never sticks in saving.
    dispatched.length = 0;
    const secondSave = Promise.withResolvers<void>();
    view.rerender(
      <LogProvider>
        <CalendarMetadataForm
          dispatchModal={(event) => dispatched.push(event)}
          initialDraft={{
            calendarName: "Work",
            color: "blue",
            description: "",
            timeZone: "",
          }}
          isCreate={false}
          nextModalOpId={makeOpIdGenerator()}
          phase={{ status: "form" }}
          submitLabel="Save Calendar"
          title="Edit Calendar"
          writer={{
            canWrite: true,
            ready: true,
            savePatch: () => secondSave.promise,
          }}
        />
      </LogProvider>,
    );
    fireEvent.click(view.getByRole("button", { name: "Save Calendar" }));
    view.unmount();
    secondSave.reject(new Error("document removed"));
    await waitFor(() =>
      expect(dispatched).toEqual([
        { opId: 1, type: "begin-save" },
        { opId: 1, type: "save-failed" },
      ]),
    );
  });

  test("ignores synchronous double-submit before phase transitions to saving and allows retry after failure", async () => {
    const dispatched: CalendarModalEvent[] = [];
    const patches: Array<Record<string, string>> = [];
    let pending = Promise.withResolvers<void>();

    const view = render(
      <LogProvider>
        <CalendarMetadataForm
          dispatchModal={(event) => dispatched.push(event)}
          initialDraft={{
            calendarName: "Work",
            color: "blue",
            description: "",
            timeZone: "",
          }}
          isCreate={false}
          nextModalOpId={makeOpIdGenerator()}
          phase={{ status: "form" }}
          submitLabel="Save Calendar"
          title="Edit Calendar"
          writer={{
            canWrite: true,
            ready: true,
            savePatch: (patch) => {
              patches.push(patch);
              return pending.promise;
            },
          }}
        />
      </LogProvider>,
    );

    fireEvent.change(view.getByLabelText("Calendar Name"), {
      target: { value: "Team" },
    });
    const form = view.container.querySelector("form");
    if (!form) throw new Error("Expected form element");

    // Two synchronous submits before phase updates must only invoke savePatch once.
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(patches).toEqual([{ calendarName: "Team" }]);
    expect(dispatched).toEqual([{ opId: 1, type: "begin-save" }]);

    // After failure, the ref guard clears so a subsequent retry succeeds.
    pending.reject(new Error("transient write error"));
    await view.findByRole("alert");
    pending = Promise.withResolvers<void>();
    fireEvent.submit(form);
    expect(patches).toEqual([
      { calendarName: "Team" },
      { calendarName: "Team" },
    ]);
    pending.resolve();
    await waitFor(() =>
      expect(dispatched).toEqual([
        { opId: 1, type: "begin-save" },
        { opId: 1, type: "save-failed" },
        { opId: 2, type: "begin-save" },
        { opId: 2, type: "save-succeeded" },
      ]),
    );
  });

  test("a new calendar is saved with everything that was filled in", async () => {
    const saved: Array<Record<string, string>> = [];
    const view = render(
      <LogProvider>
        <CalendarMetadataForm
          dispatchModal={() => undefined}
          initialDraft={{
            calendarName: "",
            color: "blue",
            description: "",
            timeZone: "",
          }}
          isCreate
          nextModalOpId={makeOpIdGenerator()}
          phase={{ status: "form" }}
          submitLabel="Create Calendar"
          title="New Calendar"
          writer={{
            canWrite: true,
            ready: true,
            savePatch: async (patch) => {
              saved.push(patch);
            },
          }}
        />
      </LogProvider>,
    );
    for (const [label, value] of [
      ["Calendar Name", " Family "],
      ["Description", "Shared events"],
      ["Time Zone", "Europe/Berlin"],
    ] as const) {
      fireEvent.change(view.getByLabelText(label), { target: { value } });
    }
    fireEvent.click(view.getByRole("radio", { name: "Green" }));
    fireEvent.click(view.getByRole("button", { name: "Create Calendar" }));

    await waitFor(() =>
      expect(saved).toEqual([
        {
          calendarName: "Family",
          color: "green",
          description: "Shared events",
          timeZone: "Europe/Berlin",
        },
      ]),
    );
  });
});
