import type { TrackerReadRowProps } from "../shared/tracker/TrackerDocument";
import { TrackerReadCard } from "../shared/tracker/TrackerReadCard";
import {
  formatTrackerMeasuredAt,
  TRACKER_ABSENT_VALUE,
} from "../shared/tracker/trackerValues";
import {
  formatWeight,
  formatWeightChange,
  toWeightEntryDetailFields,
  type WeightEntryRow,
} from "./weightEntries";

export function WeightEntryReadRow(
  params: TrackerReadRowProps<WeightEntryRow>,
) {
  const { previous, resolveRowWriter, row } = params;
  return (
    <TrackerReadCard
      {...params}
      cells={[
        { label: "Weight", text: formatWeight(row) },
        {
          label: "Change",
          text: formatWeightChange(row, previous) ?? TRACKER_ABSENT_VALUE,
        },
        { label: "Measured", text: formatTrackerMeasuredAt(row.measuredAt) },
      ]}
      detailFields={toWeightEntryDetailFields(row, resolveRowWriter)}
      detailLabel="Attribution"
      notes={row.notes}
      rowLabel="Entry"
    />
  );
}
