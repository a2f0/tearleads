import { TrackerInputField } from "./TrackerFormControls";

/** The inputs every dated measurement ends with: when it was taken, and a note. */
export function TrackerMeasuredFields(params: {
  /** Starts the class of each field, as in "weight-entry". */
  classPrefix: string;
  controlsDisabled: boolean;
  entry: { readonly measuredAt: string; readonly notes: string };
  /** Starts the name of each input, as in "Entry 1". */
  labelPrefix: string;
  notesPlaceholder: string;
  onChange: (field: "measuredAt" | "notes", value: string) => void;
}) {
  const { classPrefix, controlsDisabled, entry, labelPrefix, onChange } =
    params;
  return (
    <>
      <TrackerInputField
        aria-label={`${labelPrefix} measured at`}
        className={`${classPrefix}-field-measured tracker-entry-field--measured-at`}
        disabled={controlsDisabled}
        label="Measured At"
        onChange={(event) => onChange("measuredAt", event.target.value)}
        type="datetime-local"
        value={entry.measuredAt}
      />
      <TrackerInputField
        aria-label={`${labelPrefix} notes`}
        autoComplete="off"
        className={`${classPrefix}-notes-field`}
        disabled={controlsDisabled}
        label="Notes"
        onChange={(event) => onChange("notes", event.target.value)}
        placeholder={params.notesPlaceholder}
        value={entry.notes}
      />
    </>
  );
}
