import {
  BLOOD_PRESSURE_DIASTOLIC_FIELD,
  BLOOD_PRESSURE_DOCUMENT_KIND,
  BLOOD_PRESSURE_MEASURED_AT_FIELD,
  BLOOD_PRESSURE_NOTES_FIELD,
  BLOOD_PRESSURE_PULSE_FIELD,
  BLOOD_PRESSURE_SYSTOLIC_FIELD,
  BLOOD_PRESSURE_TRACKER_NAME_FIELD,
} from "@tearleads/app-domain/document-types/blood-pressure/bloodPressureDocumentDefinition";
import { StructuredDocument } from "../shared/structured/StructuredDocument";
import { TrackerDocument } from "../shared/tracker/TrackerDocument";
import {
  type NamedTrackerFieldsProps,
  TrackerNameEditFields,
} from "../shared/tracker/TrackerNameEditFields";
import {
  namedTrackerFieldsState,
  useTrackerDocument,
} from "../shared/tracker/useTrackerDocument";
import { BloodPressureReadingEditRow } from "./BloodPressureEditRow";
import { BloodPressureGraph } from "./BloodPressureGraph";
import type { BloodPressureQuickReading } from "./BloodPressureInputs";
import { BloodPressureQuickAdd } from "./BloodPressureQuickAdd";
import { BloodPressureReadingReadRow } from "./BloodPressureReadRow";
import { BloodPressureReadTable } from "./BloodPressureReadTable";
import {
  type BloodPressureReadingRow,
  toBloodPressureReadingRows,
} from "./bloodPressureReadings";
import "./BloodPressure.css";

export function BloodPressureFields(
  params: NamedTrackerFieldsProps<
    BloodPressureReadingRow,
    BloodPressureQuickReading
  >,
) {
  return (
    <TrackerDocument
      {...params}
      editActionId="blood-pressure-toggle-edit"
      emptyLabel="No readings"
      graph={<BloodPressureGraph readings={params.rows} />}
      listLabel="Readings"
      renderDocumentFields={({ controlsDisabled, isEditing }) =>
        isEditing ? (
          <TrackerNameEditFields
            ariaLabel="Blood pressure tracker name"
            controlsDisabled={controlsDisabled}
            label="Tracker Name"
            placeholder="Morning readings"
            tracker={params}
          />
        ) : null
      }
      renderEditRow={(row) => <BloodPressureReadingEditRow {...row} />}
      renderQuickAdd={(form) => <BloodPressureQuickAdd {...form} />}
      renderReadRow={(row) => <BloodPressureReadingReadRow {...row} />}
      renderReadTable={(table) => <BloodPressureReadTable {...table} />}
    />
  );
}

export function BloodPressure(params: {
  initialEditing?: boolean | undefined;
}) {
  const tracker = useTrackerDocument(params.initialEditing);

  return (
    <StructuredDocument
      fields={
        <BloodPressureFields
          {...namedTrackerFieldsState(
            tracker,
            BLOOD_PRESSURE_DOCUMENT_KIND,
            BLOOD_PRESSURE_TRACKER_NAME_FIELD,
          )}
          onAddRow={(reading) =>
            tracker.addRow({
              [BLOOD_PRESSURE_SYSTOLIC_FIELD]: reading.systolic,
              [BLOOD_PRESSURE_DIASTOLIC_FIELD]: reading.diastolic,
              [BLOOD_PRESSURE_PULSE_FIELD]: reading.pulse,
              [BLOOD_PRESSURE_MEASURED_AT_FIELD]: reading.measuredAt,
              [BLOOD_PRESSURE_NOTES_FIELD]: reading.notes,
            })
          }
          rows={toBloodPressureReadingRows(tracker.rows, tracker.readCell)}
        />
      }
    />
  );
}
