import { afterEach, expect, spyOn, test } from "bun:test";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { createRef } from "react";
import * as documentsProviderModule from "../../../stores/documents/DocumentsProvider";
import { CalendarSegmentedControl } from "../CalendarSegmentedControl";
import { CalendarCreateFolderSelect } from "./CalendarCreateFolderSelect";
import { CalendarDialog, CalendarSourceProvider } from "./CalendarDialogParts";
import { CalendarTargetSelect } from "./CalendarEventTargetSelect";
import { CalendarImportDestinationFields } from "./CalendarImportFormParts";
import { CalendarRecurringDeleteDialog } from "./CalendarRecurringScopeParts";

const restorers: Array<() => void> = [];

afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) restore();
});

function optionTexts(select: HTMLElement) {
  return within(select)
    .getAllByRole("option")
    .map((option) => option.textContent);
}

test("a dialog is modal, has its name, and gives its body to the caller", () => {
  const bodyRef = createRef<HTMLDivElement>();
  const view = render(
    <CalendarDialog aria-label="Edit Calendar" bodyRef={bodyRef}>
      <p>Fields</p>
    </CalendarDialog>,
  );
  const dialog = view.getByRole("dialog", { name: "Edit Calendar" });

  expect(dialog.getAttribute("aria-modal")).toBe("true");
  expect(bodyRef.current?.textContent).toBe("Fields");
  expect(bodyRef.current?.tabIndex).toBe(-1);
});

test("a calendar that has no document yet is opened without a document id", () => {
  const opened: Array<
    ComponentProps<typeof documentsProviderModule.DocumentsProvider>
  > = [];
  const spy = spyOn(
    documentsProviderModule,
    "DocumentsProvider",
  ).mockImplementation(({ children, ...props }) => {
    opened.push(props);
    return <>{children}</>;
  });
  restorers.push(() => spy.mockRestore());
  const source = { containerId: "folder-1", localId: "local-1" };
  for (const documentId of [null, "document-1"]) {
    render(
      <CalendarSourceProvider source={{ ...source, documentId }}>
        content
      </CalendarSourceProvider>,
    );
  }

  const kind = { ...source, initialDocumentKind: "calendar" };
  expect(opened).toStrictEqual([kind, { ...kind, documentId: "document-1" }]);
});

test("a folder select shows where each folder is and reports the choice", () => {
  const chosen: string[] = [];
  const view = render(
    <CalendarCreateFolderSelect
      disabled={false}
      folderOptions={[
        { icon: null, id: "a", label: "Home", secondaryLabel: "Personal" },
        { icon: null, id: "b", label: "Work" },
      ]}
      missingSelectedFolder={false}
      onChange={(id) => chosen.push(id)}
      value="a"
    />,
  );
  const select = view.getByLabelText("Folder");

  expect(optionTexts(select)).toEqual(["Home (Personal)", "Work"]);
  expect(select.closest("label")?.htmlFor).toBe(select.id);
  expect(view.queryByRole("alert")).toBeNull();
  fireEvent.change(select, { target: { value: "b" } });
  expect(chosen).toEqual(["b"]);
});

test("a select whose place is gone asks for another one", () => {
  const view = render(
    <>
      <CalendarCreateFolderSelect
        disabled={false}
        folderOptions={[]}
        missingSelectedFolder
        onChange={() => undefined}
        value=""
      />
      <CalendarTargetSelect
        disabled
        missingSelectedTarget
        onChange={() => undefined}
        value=""
        writableCalendars={[]}
      />
    </>,
  );

  expect(optionTexts(view.getByLabelText("Folder"))).toEqual([
    "Choose a folder…",
  ]);
  expect(optionTexts(view.getByLabelText("Calendar"))).toEqual([
    "Choose a calendar…",
  ]);
  expect(view.getByLabelText("Calendar")).toHaveProperty("disabled", true);
  expect(view.getAllByRole("alert").map((alert) => alert.textContent)).toEqual([
    "The selected folder is no longer writable. Choose another folder to continue.",
    "The selected calendar is no longer writable. Choose another calendar to continue.",
  ]);
});

test("a segmented control presses the current value and reports another one", () => {
  const chosen: number[] = [];
  const options = [
    { label: "Sunday", value: 0 },
    { label: "Monday", value: 1 },
  ];
  const control = (disabled: boolean) => (
    <CalendarSegmentedControl
      className="extra"
      disabled={disabled}
      label="Week start"
      onChange={(value) => chosen.push(value)}
      options={options}
      value={0}
    />
  );
  const view = render(control(false));

  expect(view.getByRole("group", { name: "Week start" }).className).toBe(
    "calendar-segmented extra",
  );
  expect(view.getByRole("button", { pressed: true }).textContent).toBe(
    "Sunday",
  );
  expect(view.getByText("Sunday").className).toContain("--active");
  expect(view.getByText("Monday").className).not.toContain("--active");
  fireEvent.click(view.getByText("Monday"));
  expect(chosen).toEqual([1]);
  view.rerender(control(true));
  expect(view.getByText("Monday")).toHaveProperty("disabled", true);
});

test.each([
  ["occurrence", "Delete Occurrence"],
  ["series", "Delete Series"],
] as const)("deleting the %s runs only that deletion", (scope, button) => {
  const deleted: string[] = [];
  const remove = (what: string) => async () => {
    deleted.push(what);
    return true;
  };
  const view = render(
    <CalendarRecurringDeleteDialog
      defaultScope={scope === "series" ? "occurrence" : "series"}
      eventTitle=""
      occurrenceDate="2026-07-02"
      onCancel={() => undefined}
      onDeleteOccurrence={remove("occurrence")}
      onDeleteSeries={remove("series")}
    />,
  );

  expect(view.getByRole("dialog").textContent).toContain(
    "only the 2026-07-02 occurrence of “Untitled event” or the recurring series (occurrences edited separately will remain).",
  );
  fireEvent.click(
    view.getByLabelText(
      scope === "series"
        ? "All events in series"
        : "This occurrence (2026-07-02)",
    ),
  );
  fireEvent.click(view.getByRole("button", { name: button }));
  expect(deleted).toEqual([scope]);
});

test("the choice of what to delete is fixed while it is deleted", () => {
  const view = render(
    <CalendarRecurringDeleteDialog
      defaultScope="occurrence"
      eventTitle="Standup"
      occurrenceDate="2026-07-02"
      onCancel={() => undefined}
      onDeleteOccurrence={() => new Promise(() => undefined)}
      onDeleteSeries={async () => true}
    />,
  );
  fireEvent.click(view.getByRole("button", { name: "Delete Occurrence" }));
  for (const choice of view.getAllByRole("radio")) {
    expect(choice).toHaveProperty("disabled", true);
  }
});

test("an import goes to an existing calendar or to a new one with a name", () => {
  const log: string[] = [];
  const view = render(
    <CalendarImportDestinationFields
      canCreateNew
      canUseExisting
      effectiveMode="new"
      existingTarget={null}
      folderOptions={[]}
      missingExistingTarget={false}
      missingSelectedFolder={false}
      newCalendarName="Team"
      newNameId="new-name"
      onChangeMode={(mode) => log.push(mode)}
      onChangeNewCalendarName={(name) => log.push(name)}
      onSelectCalendar={() => undefined}
      onSelectFolder={() => undefined}
      saving={false}
      selectedFolderId={null}
      writableCalendars={[]}
    />,
  );

  fireEvent.change(view.getByLabelText("Calendar Name"), {
    target: { value: "Team 2027" },
  });
  fireEvent.click(view.getByRole("button", { name: "Existing Calendar" }));
  expect(log).toEqual(["Team 2027", "existing"]);
});
