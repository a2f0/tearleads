import type { TrackerEditRowProps } from "../shared/tracker/TrackerDocument";
import { TrackerRowActions } from "../shared/tracker/TrackerFormControls";
import {
  BloodPressureInputs,
  type BloodPressureQuickReading,
} from "./BloodPressureInputs";
import type { BloodPressureReadingRow } from "./bloodPressureReadings";

// A single reading in edit mode: the measurement inputs, when it was taken, its
// notes, and the controls that save or remove it.
export function BloodPressureReadingEditRow(
  params: TrackerEditRowProps<
    BloodPressureReadingRow,
    keyof BloodPressureQuickReading
  >,
) {
  const { controlsDisabled, index, row } = params;
  return (
    <div className="blood-pressure-reading-row tracker-edit-row">
      <BloodPressureInputs
        controlsDisabled={controlsDisabled}
        labelPrefix={`Reading ${index + 1}`}
        measurementPattern="\d*"
        onChange={params.onUpdate}
        reading={row}
      />
      <TrackerRowActions
        disabled={controlsDisabled}
        onRemove={params.onRemove}
        onSave={params.onSave}
        rowName={`reading ${index + 1}`}
      />
    </div>
  );
}
