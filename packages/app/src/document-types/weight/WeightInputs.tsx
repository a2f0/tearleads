import {
  isValidWeightMeasurement,
  WEIGHT_MEASUREMENT_FIELD,
  type WeightUnit,
} from "@tearleads/app-domain/document-types/weight/weightDocumentDefinition";
import { TrackerInputField } from "../shared/tracker/TrackerFormControls";
import { TrackerMeasuredFields } from "../shared/tracker/TrackerMeasuredFields";

export interface WeightQuickEntry {
  measuredAt: string;
  notes: string;
  weight: string;
}

/** The inputs of one entry: one that is being added, or one being edited. */
export function WeightInputs(params: {
  controlsDisabled: boolean;
  entry: WeightQuickEntry;
  /** Starts the name of each input, as in "Entry 1". */
  labelPrefix: string;
  /** What the browser checks the weight against. */
  measurementPattern?: string | undefined;
  onChange: (field: keyof WeightQuickEntry, value: string) => void;
  unit: WeightUnit;
}) {
  const { controlsDisabled, entry, labelPrefix, onChange, unit } = params;
  const invalid =
    entry.weight.length > 0 && !isValidWeightMeasurement(entry.weight);
  return (
    <>
      <TrackerInputField
        aria-invalid={invalid ? "true" : undefined}
        aria-label={`${labelPrefix} weight`}
        autoComplete="off"
        className="weight-entry-field-weight tracker-entry-field--measurement"
        disabled={controlsDisabled}
        inputMode="decimal"
        label={`Weight (${unit})`}
        onChange={(event) =>
          onChange(WEIGHT_MEASUREMENT_FIELD, event.target.value)
        }
        pattern={params.measurementPattern}
        placeholder={unit === "kg" ? "82.5" : "180.5"}
        value={entry.weight}
      />
      <TrackerMeasuredFields
        classPrefix="weight-entry"
        controlsDisabled={controlsDisabled}
        entry={entry}
        labelPrefix={labelPrefix}
        notesPlaceholder="Before breakfast"
        onChange={onChange}
      />
    </>
  );
}
