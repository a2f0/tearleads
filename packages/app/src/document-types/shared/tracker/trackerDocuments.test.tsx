import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent } from "@testing-library/react";
import {
  renderMemoryDocument,
  storedRow,
} from "../../../../test/helpers/trackers/memoryDocument";
import {
  clickButton,
  getButton,
  getInput,
} from "../../../../test/helpers/trackers/trackerDocumentSuite";
import { BloodPressure } from "../../blood-pressure/BloodPressure";
import { EnvFile } from "../../env-file/EnvFile";
import { Weight } from "../../weight/Weight";

/** What the three named trackers write into their documents, and when. */

afterEach(cleanup);

const trackers = [
  {
    Tracker: BloodPressure,
    added: {
      fields: {
        "Quick add diastolic": "78",
        "Quick add measured at": "2026-07-25T08:30",
        "Quick add notes": "After waking",
        "Quick add systolic": "119",
      },
      noun: "Reading",
      row: {
        diastolic: "78",
        measuredAt: "2026-07-25T08:30",
        notes: "After waking",
        pulse: "",
        systolic: "119",
      },
    },
    cell: { field: "systolic", label: "systolic" },
    documentKind: "blood_pressure",
    name: { field: "trackerName", label: "Blood pressure tracker name" },
    rowLabel: "Reading",
    structuredFields: {},
  },
  {
    Tracker: Weight,
    added: {
      fields: {
        "Quick add measured at": "2026-07-25T08:30",
        "Quick add weight": "80",
      },
      noun: "Entry",
      // A new entry keeps the unit that the tracker had when it was added.
      row: {
        measuredAt: "2026-07-25T08:30",
        notes: "",
        unit: "kg",
        weight: "80",
      },
    },
    cell: { field: "weight", label: "weight" },
    documentKind: "weight",
    name: { field: "trackerName", label: "Weight tracker name" },
    rowLabel: "Entry",
    structuredFields: { unit: "kg" },
  },
  {
    Tracker: EnvFile,
    added: {
      fields: {
        "Quick add env variable key": "API_TOKEN",
        "Quick add env variable value": "secret",
      },
      noun: "Variable",
      row: { key: "API_TOKEN", value: "secret" },
    },
    cell: { field: "key", label: "key" },
    documentKind: "env_file",
    name: { field: "fileName", label: ".env file name" },
    rowLabel: "Env variable",
    structuredFields: {},
  },
] as const;

for (const { Tracker, added, cell, name, rowLabel, ...shown } of trackers) {
  const firstCell = `${rowLabel} 1 ${cell.label}`;
  const secondCell = `${rowLabel} 2 ${cell.label}`;
  const document = {
    documentKind: shown.documentKind,
    rows: [
      storedRow("row-1", { [cell.field]: "11" }),
      storedRow("row-2", { [cell.field]: "12" }),
    ],
    structuredFields: { ...shown.structuredFields, [name.field]: "Stored" },
  };

  describe(shown.documentKind, () => {
    test("edits are written to the document", async () => {
      const { view, writes } = renderMemoryDocument(
        <Tracker initialEditing />,
        document,
      );
      expect(getInput(view, name.label).value).toBe("Stored");

      fireEvent.change(getInput(view, name.label), {
        target: { value: "Renamed" },
      });
      fireEvent.change(getInput(view, firstCell), { target: { value: "13" } });
      // The input shows the edit before the store has taken it.
      expect(getInput(view, firstCell).value).toBe("13");
      clickButton(view, `Remove ${rowLabel.toLowerCase()} 2`);
      clickButton(view, `Add ${added.noun}`);
      for (const [label, value] of Object.entries(added.fields)) {
        fireEvent.change(getInput(view, label), { target: { value } });
      }
      await act(async () => clickButton(view, `Save ${added.noun}`));

      expect(writes).toEqual([
        [
          "setStructuredFields",
          document.documentKind,
          { [name.field]: "Renamed" },
        ],
        ["updateRowFields", "row-1", { [cell.field]: "13" }],
        ["removeRow", "row-2"],
        ["addRow", added.row],
      ]);
    });

    test("a row's Edit opens only that row", () => {
      const { view } = renderMemoryDocument(<Tracker />, document);

      clickButton(view, `${rowLabel} 2 actions`);
      clickButton(view, "Edit");

      expect(getInput(view, secondCell).value).toBe("12");
      expect(view.queryByLabelText(firstCell)).toBeNull();
      clickButton(view, "Toolbar Save");
      expect(view.queryByLabelText(secondCell)).toBeNull();
    });

    test("a document that cannot be written is only read", () => {
      const { view } = renderMemoryDocument(<Tracker initialEditing />, {
        ...document,
        canWrite: false,
      });

      expect(view.queryByRole("textbox")).toBeNull();
      expect(
        view.queryByRole("button", { name: `Add ${added.noun}` }),
      ).toBeNull();
      expect(getButton(view, "Toolbar Edit").disabled).toBe(true);
    });

    test("the name waits for the document", () => {
      const { view } = renderMemoryDocument(<Tracker initialEditing />, {
        ...document,
        ready: false,
      });

      expect(getInput(view, name.label).placeholder).toBe("Loading...");
      expect(getInput(view, name.label).disabled).toBe(true);
    });
  });
}
