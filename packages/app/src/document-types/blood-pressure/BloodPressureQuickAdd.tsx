import { isValidBloodPressureMeasurement } from "@tearleads/app-domain/document-types/blood-pressure/bloodPressureDocumentDefinition";
import type { TrackerQuickAddProps } from "../shared/tracker/TrackerDocument";
import { TrackerQuickAdd } from "../shared/tracker/TrackerQuickAdd";
import { currentTrackerDateTime } from "../shared/tracker/trackerValues";
import {
  BloodPressureInputs,
  type BloodPressureQuickReading,
} from "./BloodPressureInputs";

const EMPTY_READING: BloodPressureQuickReading = {
  diastolic: "",
  measuredAt: "",
  notes: "",
  pulse: "",
  systolic: "",
};

export function BloodPressureQuickAdd(
  params: TrackerQuickAddProps<BloodPressureQuickReading>,
) {
  return (
    <TrackerQuickAdd
      {...params}
      addLabel="Add Reading"
      className="blood-pressure-reading-row"
      createEntry={() => ({
        ...EMPTY_READING,
        measuredAt: currentTrackerDateTime(),
      })}
      emptyEntry={EMPTY_READING}
      isValid={(reading) =>
        isValidBloodPressureMeasurement(reading.systolic) &&
        isValidBloodPressureMeasurement(reading.diastolic) &&
        (reading.pulse.length === 0 ||
          isValidBloodPressureMeasurement(reading.pulse))
      }
      renderFields={(reading, onChange) => (
        <BloodPressureInputs
          controlsDisabled={params.controlsDisabled}
          labelPrefix="Quick add"
          onChange={onChange}
          reading={reading}
        />
      )}
      saveLabel="Save Reading"
    />
  );
}
