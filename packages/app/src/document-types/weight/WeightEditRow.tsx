import type { TrackerEditRowProps } from "../shared/tracker/TrackerDocument";
import { TrackerRowActions } from "../shared/tracker/TrackerFormControls";
import { WeightInputs, type WeightQuickEntry } from "./WeightInputs";
import type { WeightEntryRow } from "./weightEntries";

// A single entry in edit mode: the weight itself, when it was taken, its notes,
// and the controls that save or remove it.
export function WeightEntryEditRow(
  params: TrackerEditRowProps<WeightEntryRow, keyof WeightQuickEntry>,
) {
  const { controlsDisabled, index, row } = params;
  return (
    <div className="weight-entry-row tracker-edit-row">
      <WeightInputs
        controlsDisabled={controlsDisabled}
        entry={row}
        labelPrefix={`Entry ${index + 1}`}
        measurementPattern="\d*(\.\d{1,2})?"
        onChange={params.onUpdate}
        unit={row.unit}
      />
      <TrackerRowActions
        disabled={controlsDisabled}
        onRemove={params.onRemove}
        onSave={params.onSave}
        rowName={`entry ${index + 1}`}
      />
    </div>
  );
}
