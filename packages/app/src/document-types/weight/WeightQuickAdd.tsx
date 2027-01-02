import {
  isValidWeightMeasurement,
  type WeightUnit,
} from "@tearleads/app-domain/document-types/weight/weightDocumentDefinition";
import type { TrackerQuickAddProps } from "../shared/tracker/TrackerDocument";
import { TrackerQuickAdd } from "../shared/tracker/TrackerQuickAdd";
import { currentTrackerDateTime } from "../shared/tracker/trackerValues";
import { WeightInputs, type WeightQuickEntry } from "./WeightInputs";

const EMPTY_ENTRY: WeightQuickEntry = {
  measuredAt: "",
  notes: "",
  weight: "",
};

export function WeightQuickAdd({
  unit,
  ...form
}: TrackerQuickAddProps<WeightQuickEntry> & { unit: WeightUnit }) {
  return (
    <TrackerQuickAdd
      {...form}
      addLabel="Add Entry"
      className="weight-entry-row"
      createEntry={() => ({
        ...EMPTY_ENTRY,
        measuredAt: currentTrackerDateTime(),
      })}
      emptyEntry={EMPTY_ENTRY}
      isValid={(entry) => isValidWeightMeasurement(entry.weight)}
      renderFields={(entry, onChange) => (
        <WeightInputs
          controlsDisabled={form.controlsDisabled}
          entry={entry}
          labelPrefix="Quick add"
          onChange={onChange}
          unit={unit}
        />
      )}
      saveLabel="Save Entry"
    />
  );
}
