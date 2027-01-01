import { afterEach, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { DocumentRowHost } from "../../../test/helpers/documentRowHost";
import {
  getButton,
  getInput,
  sharedFieldsProps,
  type TrackerFieldsTestParams,
  testMeasurementTracker,
} from "../../../test/helpers/trackers/trackerDocumentSuite";
import {
  attributedMetadata,
  makeReading,
} from "../../../test/helpers/trackers/trackerRowFixtures";
import { BloodPressureFields } from "./BloodPressure";
import type { BloodPressureQuickReading } from "./BloodPressureQuickAdd";
import type { BloodPressureReadingRow } from "./bloodPressureReadings";

afterEach(cleanup);

const readings: BloodPressureReadingRow[] = [
  makeReading({
    id: "r1",
    systolic: "120",
    diastolic: "80",
    pulse: "72",
    measuredAt: "2026-07-16T08:30",
    notes: "Before coffee",
    updatedAt: "2026-07-16T08:30:00.000Z",
    updatedBy: "user-alice",
    updatedByPeer: "7",
  }),
  makeReading({
    id: "r2",
    systolic: "118",
    diastolic: "76",
    measuredAt: "2026-07-16T20:15",
  }),
];

function renderBloodPressureFields(
  params?: TrackerFieldsTestParams<
    BloodPressureReadingRow,
    BloodPressureQuickReading
  >,
) {
  return render(
    <DocumentRowHost>
      <BloodPressureFields
        {...sharedFieldsProps(params)}
        editingReadingId={params?.editingRowId}
        onAddReading={
          params?.onAddRow ?? (() => Promise.resolve("new-reading"))
        }
        onRemoveReading={params?.onRemoveRow ?? (() => undefined)}
        onRenameTracker={params?.onRename ?? (() => undefined)}
        onUpdateReading={params?.onUpdateRow ?? (() => undefined)}
        readings={params?.rows ?? readings}
        trackerName={params?.name ?? "Home log"}
        trackerNameInputId="blood-pressure-name"
      />
    </DocumentRowHost>,
  );
}

testMeasurementTracker({
  addLabel: "Add Reading",
  // Systolic was last written by peer 9, every other cell by peer 7.
  attributedRow: makeReading({
    ...attributedMetadata,
    id: "r1",
    systolic: "120",
    diastolic: "80",
    pulse: "72",
    measuredAt: "2026-07-16T08:30",
    notes: "Before coffee",
    fieldEditors: {
      systolic: "9",
      diastolic: "7",
      pulse: "7",
      measuredAt: "7",
      notes: "7",
    },
  }),
  blankRow: makeReading({ id: "r2" }),
  documentTitle: "Blood Pressure Tracker",
  editControls: ["Blood pressure tracker name", "Reading 1 systolic"],
  edits: {
    cells: [
      ["Reading 1 systolic", "125"],
      ["Reading 2 notes", "After walk"],
    ],
    name: "Clinic",
    updates: [
      ["r1", "systolic", "125"],
      ["r2", "notes", "After walk"],
    ],
  },
  emptyLabel: "No readings",
  hiddenValues: ["120", "Before coffee"],
  invalidQuickAdd: {
    fields: [
      ["Quick add systolic", "900"],
      ["Quick add diastolic", "80"],
    ],
    plural: "readings",
  },
  nameLabel: "Blood pressure tracker name",
  nameNoun: "tracker",
  noun: "reading",
  quickAdd: {
    fields: [
      ["Quick add systolic", "119"],
      ["Quick add diastolic", "78"],
      ["Quick add pulse", "68"],
      ["Quick add measured at", "2026-07-25T08:30"],
      ["Quick add notes", "After waking"],
    ],
    saved: {
      diastolic: "78",
      measuredAt: "2026-07-25T08:30",
      notes: "After waking",
      pulse: "68",
      systolic: "119",
    },
  },
  render: renderBloodPressureFields,
  rowLabel: "Reading",
  saveLabel: "Save Reading",
  secondRowCell: "Reading 2 systolic",
});

test("renders readings as editable measurement rows", () => {
  const view = renderBloodPressureFields();

  expect(getInput(view, "Blood pressure tracker name").value).toBe("Home log");
  expect(getInput(view, "Reading 1 systolic").value).toBe("120");
  expect(getInput(view, "Reading 1 diastolic").value).toBe("80");
  expect(getInput(view, "Reading 1 pulse").value).toBe("72");
  expect(getInput(view, "Reading 1 measured at").value).toBe(
    "2026-07-16T08:30",
  );
  expect(
    view.container.querySelector(".blood-pressure-reading-row"),
  ).toBeTruthy();
});

test("read mode renders formatted measurements", () => {
  const view = renderBloodPressureFields({
    currentAuthorId: "user-alice",
    isEditing: false,
  });
  expect(view.queryByText("Home log")).toBeNull();
  expect(view.getByText("120/80 mmHg")).toBeTruthy();
  expect(view.getByText("72 bpm")).toBeTruthy();
  expect(view.getByText("2026-07-16 08:30")).toBeTruthy();
  expect(view.getByText("Before coffee")).toBeTruthy();
  expect(view.queryByLabelText("Blood pressure tracker name")).toBeNull();
});

test("read mode tolerates missing reading values", () => {
  const view = renderBloodPressureFields({
    rows: [makeReading({ id: "r-missing" })],
    isEditing: false,
  });

  // Reading pair, pulse, and measured time all fall back to None.
  expect(view.getAllByText("None")).toHaveLength(3);
});

test("a row-specific edit keeps the other readings saved", () => {
  const view = renderBloodPressureFields({ editingRowId: "r2" });

  expect(view.queryByLabelText("Reading 1 systolic")).toBeNull();
  expect(view.getByLabelText("Reading 2 systolic")).toBeTruthy();
  expect(getButton(view, "Reading 1 actions")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Reading 2 actions" })).toBeNull();
});

test("marks out-of-range measurements invalid without blocking edits", () => {
  const view = renderBloodPressureFields({
    rows: [makeReading({ id: "r-bad", systolic: "1200", diastolic: "80" })],
  });

  expect(
    view.getByLabelText("Reading 1 systolic").getAttribute("aria-invalid"),
  ).toBe("true");
  expect(
    view.getByLabelText("Reading 1 diastolic").getAttribute("aria-invalid"),
  ).toBeNull();
});
