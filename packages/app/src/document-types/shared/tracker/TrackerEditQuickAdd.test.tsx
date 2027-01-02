import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { trackerFieldsProps } from "../../../../test/helpers/trackers/trackerDocumentSuite";
import {
  makeEntry,
  makeReading,
  makeVariable,
} from "../../../../test/helpers/trackers/trackerRowFixtures";
import { WithWindowToolbar } from "../../../../test/helpers/windowToolbarProbe";
import { BloodPressureFields } from "../../blood-pressure/BloodPressure";
import { EnvFileFields } from "../../env-file/EnvFile";
import { WeightFields } from "../../weight/Weight";
import type { NamedTrackerFieldsProps } from "./TrackerNameEditFields";
import type { TrackerRow } from "./trackerRows";

afterEach(cleanup);

/** A tracker being edited that keeps the rows added to it. */
function EditedTracker<Row extends TrackerRow, QuickRow>(params: {
  existingRow: Row;
  makeRow: (added: QuickRow & { id: string }) => Row;
  renderFields: (props: NamedTrackerFieldsProps<Row, QuickRow>) => ReactNode;
}) {
  const [rows, setRows] = useState([params.existingRow]);

  return (
    <WithWindowToolbar>
      {params.renderFields({
        ...trackerFieldsProps<Row, QuickRow>({ name: "Home log", rows }),
        isEditing: true,
        onAddRow: (added) => {
          const row = params.makeRow({ ...added, id: "added" });
          setRows((current) => [...current, row]);
          return Promise.resolve(row.id);
        },
      })}
    </WithWindowToolbar>
  );
}

const trackers = [
  {
    addLabel: "Add Reading",
    cell: "systolic",
    filled: { "Quick add diastolic": "76", "Quick add systolic": "118" },
    name: "edit-mode blood pressure quick-add saves only the added row",
    rowLabel: "Reading",
    saveLabel: "Save Reading",
    tracker: (
      <EditedTracker
        existingRow={makeReading({ id: "existing", systolic: "120" })}
        makeRow={makeReading}
        renderFields={(props) => <BloodPressureFields {...props} />}
      />
    ),
  },
  {
    addLabel: "Add Entry",
    cell: "weight",
    filled: { "Quick add weight": "179" },
    name: "edit-mode weight quick-add saves only the added row",
    rowLabel: "Entry",
    saveLabel: "Save Entry",
    tracker: (
      <EditedTracker
        existingRow={makeEntry({ id: "existing", weight: "180" })}
        makeRow={makeEntry}
        renderFields={(props) => (
          <WeightFields {...props} onChangeUnit={() => undefined} unit="lb" />
        )}
      />
    ),
  },
  {
    addLabel: "Add Variable",
    cell: "key",
    filled: { "Quick add env variable key": "API_TOKEN" },
    name: "edit-mode env quick-add saves only the added row",
    rowLabel: "Env variable",
    saveLabel: "Save Variable",
    tracker: (
      <EditedTracker
        existingRow={makeVariable({ id: "existing", key: "DEBUG" })}
        makeRow={makeVariable}
        renderFields={(props) => <EnvFileFields {...props} />}
      />
    ),
  },
];

for (const { addLabel, cell, filled, name, rowLabel, ...rest } of trackers) {
  test(name, async () => {
    const view = render(rest.tracker);
    fireEvent.click(view.getByRole("button", { name: addLabel }));
    for (const [label, value] of Object.entries(filled)) {
      fireEvent.change(view.getByLabelText(label), { target: { value } });
    }
    fireEvent.click(view.getByRole("button", { name: rest.saveLabel }));

    await waitFor(() =>
      expect(
        view.getByRole("button", { name: `${rowLabel} 2 actions` }),
      ).toBeTruthy(),
    );
    expect(view.queryByLabelText(`${rowLabel} 2 ${cell}`)).toBeNull();
    expect(view.getByLabelText(`${rowLabel} 1 ${cell}`)).toBeTruthy();
  });
}
