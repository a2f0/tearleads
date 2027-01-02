import { afterEach, expect, test } from "bun:test";
import { VEHICLE_SERVICE_LOG } from "@tearleads/app-domain/document-types/vehicle/vehicleServiceLog";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import {
  RowLogEditRow,
  type RowLogEntry,
  RowLogQuickAdd,
} from "./RowLogControls";

afterEach(cleanup);

function entry(cells: Record<string, string>): RowLogEntry {
  return {
    cells,
    createdAt: "2026-03-01T09:00:00.000Z",
    createdBy: "user-1",
    createdByPeer: null,
    fieldEditors: {},
    id: "service-1",
    updatedAt: "2026-03-01T09:00:00.000Z",
    updatedBy: "user-1",
    updatedByPeer: null,
  };
}

function renderEditRow(
  cells: Record<string, string>,
  onUpdate: (field: string, value: string) => void = () => undefined,
) {
  const view = render(
    <RowLogEditRow
      controlsDisabled={false}
      definition={VEHICLE_SERVICE_LOG}
      index={0}
      onRemove={() => undefined}
      onSave={() => undefined}
      onUpdate={onUpdate}
      row={entry(cells)}
    />,
  );
  return within(view.container);
}

test("a saved row whose required cell is cleared holds Save but not Remove", () => {
  const view = renderEditRow({ serviceDate: "2026-03-01", work: "" });
  const work = view.getByLabelText("Service 1 work performed");
  expect(work.getAttribute("aria-invalid")).toBe("true");
  expect(
    view.getByRole<HTMLButtonElement>("button", { name: "Save service 1" })
      .disabled,
  ).toBe(true);
  expect(
    view.getByRole<HTMLButtonElement>("button", { name: "Remove service 1" })
      .disabled,
  ).toBe(false);

  cleanup();
  const filled = renderEditRow({ serviceDate: "2026-03-01", work: "Tires" });
  expect(
    filled.getByRole<HTMLButtonElement>("button", { name: "Save service 1" })
      .disabled,
  ).toBe(false);
});

test("a synced unit the list lacks shows as itself and is flagged", () => {
  const view = renderEditRow({ odometerUnit: "miles", work: "Tires" });
  const unit = view.getByRole<HTMLSelectElement>("combobox", {
    name: "Service 1 unit",
  });
  expect(unit.value).toBe("miles");
  expect(unit.getAttribute("aria-invalid")).toBe("true");
  const values = Array.from(unit.options).map((option) => option.value);
  expect(new Set(values).size).toBe(values.length);
  expect(Array.from(unit.options).map((option) => option.textContent)).toEqual([
    "",
    "miles",
    "mi",
    "km",
  ]);
});

test("an edit names the cell it changes", () => {
  const edits: string[][] = [];
  const view = renderEditRow({ work: "Tires" }, (...edit) => edits.push(edit));

  fireEvent.change(view.getByLabelText("Service 1 work performed"), {
    target: { value: "Brakes" },
  });

  expect(edits).toEqual([["work", "Brakes"]]);
});

test("a new row starts with the units of the one before it", () => {
  const view = render(
    <RowLogQuickAdd
      controlsDisabled={false}
      definition={VEHICLE_SERVICE_LOG}
      entries={[entry({ currency: "EUR", odometerUnit: "km" })]}
      onAddRow={() => Promise.resolve("added")}
      onPendingChange={() => undefined}
    />,
  );

  fireEvent.click(view.getByRole("button", { name: "Add Service" }));

  expect(view.getByDisplayValue("EUR")).toBeTruthy();
  expect(view.getByDisplayValue("km")).toBeTruthy();
});
