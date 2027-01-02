import { isValidBloodPressureMeasurement } from "@tearleads/app-domain/document-types/blood-pressure/bloodPressureDocumentDefinition";
import type { TrackerReadTableProps } from "../shared/tracker/TrackerDocument";
import { TrackerIndexTable } from "../shared/tracker/TrackerIndexTable";
import type { TrackerReadColumn } from "../shared/tracker/TrackerReadTable";
import {
  type TrackerColumnContext,
  type TrackerIndexRow,
  toTrackerIndexRows,
  trackerMeasuredAtColumn,
  trackerNotesColumn,
  trackerOrdinalColumn,
  trackerUpdatedColumn,
} from "../shared/tracker/trackerIndexColumns";
import { compareTrackerNumbers } from "../shared/tracker/trackerValues";
import {
  type BloodPressureReadingRow,
  formatMeasurementPair,
  formatPulse,
  toBloodPressureReadingDetailFields,
} from "./bloodPressureReadings";

function getBloodPressureColumns(
  context: TrackerColumnContext,
): ReadonlyArray<TrackerReadColumn<TrackerIndexRow<BloodPressureReadingRow>>> {
  return [
    trackerOrdinalColumn<BloodPressureReadingRow>("Reading order"),
    {
      cell: (row) => ({
        text: formatMeasurementPair(row.entry),
        // The column ranks the pair, and diastolic settles ties between readings
        // that share a systolic — so a half-recorded reading has no place among
        // the ordered ones in either direction, not just a missing systolic.
        unranked:
          !isValidBloodPressureMeasurement(row.entry.systolic) ||
          !isValidBloodPressureMeasurement(row.entry.diastolic),
      }),
      // Systolic is the figure a reading is read by; diastolic only settles ties
      // between two readings that share it.
      compare: (left, right) =>
        compareTrackerNumbers(left.entry.systolic, right.entry.systolic) ||
        compareTrackerNumbers(left.entry.diastolic, right.entry.diastolic),
      fold: "primary",
      header: "Reading",
      id: "reading",
      monospace: true,
      width: "9rem",
    },
    {
      cell: (row) => ({
        text: formatPulse(row.entry),
        unranked: !isValidBloodPressureMeasurement(row.entry.pulse),
      }),
      compare: (left, right) =>
        compareTrackerNumbers(left.entry.pulse, right.entry.pulse),
      fold: "secondary",
      header: "Pulse",
      hideable: true,
      id: "pulse",
      monospace: true,
      width: "6rem",
    },
    trackerMeasuredAtColumn<BloodPressureReadingRow>(),
    trackerNotesColumn<BloodPressureReadingRow>(),
    trackerUpdatedColumn<BloodPressureReadingRow>(context),
  ];
}

/** The blood pressure tracker's index view: a sortable table of its readings. */
export function BloodPressureReadTable(
  params: TrackerReadTableProps<BloodPressureReadingRow>,
) {
  return (
    <TrackerIndexTable
      {...params}
      buildRows={toTrackerIndexRows}
      columnStorageKey="tearleads.blood-pressure.readings:hidden-columns:v2"
      columnWidthsStorageKey="tearleads.blood-pressure.readings:column-widths"
      detailFields={toBloodPressureReadingDetailFields}
      detailLabel="Attribution"
      emptyLabel="No readings"
      getColumns={getBloodPressureColumns}
      listLabel="Readings"
      rowLabel="Reading"
    />
  );
}
