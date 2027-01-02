import {
  BLOOD_PRESSURE_DIASTOLIC_FIELD,
  BLOOD_PRESSURE_PULSE_FIELD,
  BLOOD_PRESSURE_SYSTOLIC_FIELD,
  isValidBloodPressureMeasurement,
} from "@tearleads/app-domain/document-types/blood-pressure/bloodPressureDocumentDefinition";
import { TrackerInputField } from "../shared/tracker/TrackerFormControls";
import { TrackerMeasuredFields } from "../shared/tracker/TrackerMeasuredFields";

export interface BloodPressureQuickReading {
  diastolic: string;
  measuredAt: string;
  notes: string;
  pulse: string;
  systolic: string;
}

const MEASUREMENTS = [
  {
    field: BLOOD_PRESSURE_SYSTOLIC_FIELD,
    label: "Systolic",
    placeholder: "120",
  },
  {
    field: BLOOD_PRESSURE_DIASTOLIC_FIELD,
    label: "Diastolic",
    placeholder: "80",
  },
  { field: BLOOD_PRESSURE_PULSE_FIELD, label: "Pulse", placeholder: "72" },
] as const;

/** The inputs of one reading: one that is being added, or one being edited. */
export function BloodPressureInputs(params: {
  controlsDisabled: boolean;
  /** Starts the name of each input, as in "Reading 1". */
  labelPrefix: string;
  /** What the browser checks a measurement against. */
  measurementPattern?: string | undefined;
  onChange: (field: keyof BloodPressureQuickReading, value: string) => void;
  reading: BloodPressureQuickReading;
}) {
  const { controlsDisabled, labelPrefix, onChange, reading } = params;
  return (
    <>
      {MEASUREMENTS.map(({ field, label, placeholder }) => {
        const value = reading[field];
        const invalid =
          value.length > 0 && !isValidBloodPressureMeasurement(value);
        return (
          <TrackerInputField
            key={field}
            aria-invalid={invalid ? "true" : undefined}
            aria-label={`${labelPrefix} ${label.toLowerCase()}`}
            autoComplete="off"
            className={`blood-pressure-reading-field-${field} tracker-entry-field--measurement`}
            disabled={controlsDisabled}
            inputMode="numeric"
            label={label}
            onChange={(event) => onChange(field, event.target.value)}
            pattern={params.measurementPattern}
            placeholder={placeholder}
            value={value}
          />
        );
      })}
      <TrackerMeasuredFields
        classPrefix="blood-pressure-reading"
        controlsDisabled={controlsDisabled}
        entry={reading}
        labelPrefix={labelPrefix}
        notesPlaceholder="After walk"
        onChange={onChange}
      />
    </>
  );
}
