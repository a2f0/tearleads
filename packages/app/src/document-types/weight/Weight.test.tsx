import { afterEach, expect, test } from "bun:test";
import type { WeightUnit } from "@tearleads/app-domain/document-types/weight/weightDocumentDefinition";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { DocumentRowHost } from "../../../test/helpers/documentRowHost";
import {
  clickButton,
  getButton,
  getInput,
  type TrackerFieldsTestParams,
  testMeasurementTracker,
  trackerFieldsProps,
} from "../../../test/helpers/trackers/trackerDocumentSuite";
import {
  attributedMetadata,
  attributedResolver,
  makeEntry,
} from "../../../test/helpers/trackers/trackerRowFixtures";
import { WeightFields } from "./Weight";
import type { WeightQuickEntry } from "./WeightInputs";
import type { WeightEntryRow } from "./weightEntries";

afterEach(cleanup);

const entries: WeightEntryRow[] = [
  makeEntry({
    id: "e1",
    weight: "180.5",
    measuredAt: "2026-07-16T08:30",
    notes: "Before breakfast",
    updatedAt: "2026-07-16T08:30:00.000Z",
    updatedBy: "user-alice",
    updatedByPeer: "7",
  }),
  makeEntry({
    id: "e2",
    weight: "179",
    measuredAt: "2026-07-17T08:15",
  }),
];

// The weight was last written by peer 9, every other cell by peer 7.
const attributedEntry = makeEntry({
  ...attributedMetadata,
  id: "e1",
  weight: "180.5",
  measuredAt: "2026-07-16T08:30",
  notes: "Before breakfast",
  fieldEditors: { weight: "9", measuredAt: "7", notes: "7" },
});

function renderWeightFields(
  params?: TrackerFieldsTestParams<WeightEntryRow, WeightQuickEntry> & {
    onChangeUnit?: (unit: WeightUnit) => void;
    unit?: WeightUnit;
  },
) {
  return render(
    <DocumentRowHost>
      <WeightFields
        {...trackerFieldsProps(
          { name: "Morning weigh-ins", rows: entries },
          params,
        )}
        onChangeUnit={params?.onChangeUnit ?? (() => undefined)}
        unit={params?.unit ?? "lb"}
      />
    </DocumentRowHost>,
  );
}

testMeasurementTracker({
  addLabel: "Add Entry",
  attributedRow: attributedEntry,
  blankRow: makeEntry({ id: "e2" }),
  documentTitle: "Weight Tracker",
  editControls: ["Weight tracker name", "New entry unit", "Entry 1 weight"],
  edits: {
    cells: [
      ["Entry 1 weight", "181"],
      ["Entry 2 notes", "After run"],
    ],
    name: "Cut 2026",
    updates: [
      ["e1", "weight", "181"],
      ["e2", "notes", "After run"],
    ],
  },
  emptyLabel: "No entries",
  hiddenValues: ["180.5 lb", "Before breakfast"],
  invalidQuickAdd: {
    fields: [["Quick add weight", "0"]],
    plural: "weights",
  },
  nameLabel: "Weight tracker name",
  nameNoun: "tracker",
  noun: "entry",
  quickAdd: {
    fields: [
      ["Quick add weight", "178.5"],
      ["Quick add measured at", "2026-07-25T08:30"],
      ["Quick add notes", "Before breakfast"],
    ],
    saved: {
      measuredAt: "2026-07-25T08:30",
      notes: "Before breakfast",
      weight: "178.5",
    },
  },
  render: renderWeightFields,
  rowLabel: "Entry",
  saveLabel: "Save Entry",
  secondRowCell: "Entry 2 weight",
});

test("renders entries as editable rows", () => {
  const view = renderWeightFields();

  expect(getInput(view, "Weight tracker name").value).toBe("Morning weigh-ins");
  expect(
    (view.getByLabelText("New entry unit") as HTMLSelectElement).value,
  ).toBe("lb");
  expect(getInput(view, "Entry 1 weight").value).toBe("180.5");
  expect(getInput(view, "Entry 1 weight").pattern).toBe("\\d*(\\.\\d{1,2})?");
  expect(getInput(view, "Entry 1 measured at").value).toBe("2026-07-16T08:30");
  expect(getInput(view, "Entry 2 weight").value).toBe("179");
});

test("each weight input is labelled with its own entry's unit", () => {
  const view = renderWeightFields({
    rows: [
      makeEntry({ id: "e1", weight: "180" }),
      makeEntry({ id: "e2", unit: "kg", weight: "82" }),
    ],
  });

  expect(view.getByText("Weight (lb)")).toBeTruthy();
  expect(view.getByText("Weight (kg)")).toBeTruthy();
});

test("read mode renders formatted weights and change", () => {
  const view = renderWeightFields({
    currentAuthorId: "user-alice",
    isEditing: false,
  });

  expect(view.queryByText("Morning weigh-ins")).toBeNull();
  expect(view.queryByText("New Entry Unit")).toBeNull();
  expect(view.getByText("180.5 lb")).toBeTruthy();
  expect(view.getByText("179 lb")).toBeTruthy();
  // The first entry has nothing to compare against; the second dropped 1.5 lb
  // and carries no note — two em-dashed cells in all.
  expect(view.getAllByText("—")).toHaveLength(2);
  expect(view.getByText("−1.5 lb")).toBeTruthy();
  expect(view.getByText("2026-07-16 08:30")).toBeTruthy();
  expect(view.getByText("Before breakfast")).toBeTruthy();
  expect(view.queryByLabelText("Weight tracker name")).toBeNull();
});

test("read mode reports a gain and an unchanged weight", () => {
  const view = renderWeightFields({
    isEditing: false,
    rows: [
      makeEntry({ id: "e1", weight: "180" }),
      makeEntry({ id: "e2", weight: "182.25" }),
      makeEntry({ id: "e3", weight: "182.25" }),
    ],
  });

  expect(view.getByText("+2.25 lb")).toBeTruthy();
  expect(view.getByText("±0 lb")).toBeTruthy();
});

test("read mode tolerates missing entry values", () => {
  const view = renderWeightFields({
    rows: [makeEntry({ id: "e-missing" })],
    isEditing: false,
  });

  // Weight and measured time fall back to None; the change and the note have
  // nothing to report at all.
  expect(view.getAllByText("None")).toHaveLength(2);
  expect(view.getAllByText("—")).toHaveLength(2);
});

test("the new-entry unit stays changeable once the tracker holds entries", () => {
  // It only seeds the next entry; the ones already recorded keep their own unit,
  // so changing it never restates them.
  const unitCalls: WeightUnit[] = [];
  const view = renderWeightFields({
    onChangeUnit: (unit) => unitCalls.push(unit),
  });

  const select = view.getByLabelText("New entry unit") as HTMLSelectElement;
  expect(select.disabled).toBe(false);
  fireEvent.change(select, { target: { value: "kg" } });

  expect(unitCalls).toEqual(["kg"]);
  // The existing lb entries are untouched by the change.
  expect(view.getAllByText("Weight (lb)").length).toBe(2);
});

test("marks out-of-range weights invalid without blocking edits", () => {
  const view = renderWeightFields({
    rows: [makeEntry({ id: "e-bad", weight: "8000" })],
  });

  expect(
    view.getByLabelText("Entry 1 weight").getAttribute("aria-invalid"),
  ).toBe("true");
});

test("a targeted entry saves independently beside Remove", () => {
  const removals: string[] = [];
  const view = renderWeightFields({
    currentAuthorId: "user-alice",
    editingRowId: "e1",
    onRemoveRow: (id) => removals.push(id),
    rows: [attributedEntry, makeEntry({ id: "e2" })],
    resolveRowWriter: attributedResolver,
  });

  const remove = getButton(view, "Remove entry 1");
  const save = getButton(view, "Save entry 1");
  expect(save.parentElement).toBe(remove.parentElement);
  expect(view.queryByLabelText("Entry 2 weight")).toBeNull();
  fireEvent.click(save);
  expect(view.queryByLabelText("Entry 1 weight")).toBeNull();
  expect(view.getByText(/by user-bob/u)).toBeTruthy();
  expect(getButton(view, "Toolbar Save")).toBeTruthy();

  clickButton(view, "Entry 1 actions");
  clickButton(view, "Edit");
  clickButton(view, "Remove entry 1");
  expect(removals).toEqual(["e1"]);
});

test("a saved entry reports its change while its tracker is still edited", () => {
  const view = renderWeightFields();

  clickButton(view, "Save entry 2");

  expect(view.getByText("−1.5 lb")).toBeTruthy();
});

test.each([
  ["lb", "180.5"],
  ["kg", "82.5"],
] as const)(
  "a new entry asks for the weight in the tracker's %s",
  (unit, example) => {
    const view = renderWeightFields({
      isEditing: false,
      onEnterEdit: () => undefined,
      unit,
    });

    clickButton(view, "Add Entry");

    expect(view.getByText(`Weight (${unit})`)).toBeTruthy();
    expect(getInput(view, "Quick add weight").placeholder).toBe(example);
    expect(getInput(view, "Quick add notes").placeholder).toBe(
      "Before breakfast",
    );
  },
);
