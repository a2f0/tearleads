import type { TrackerReadRowProps } from "../shared/tracker/TrackerDocument";
import { TrackerReadCard } from "../shared/tracker/TrackerReadCard";
import { formatTrackerMeasuredAt } from "../shared/tracker/trackerValues";
import {
  type BloodPressureReadingRow,
  formatMeasurementPair,
  formatPulse,
  toBloodPressureReadingDetailFields,
} from "./bloodPressureReadings";

export function BloodPressureReadingReadRow(
  params: TrackerReadRowProps<BloodPressureReadingRow>,
) {
  const { resolveRowWriter, row } = params;
  return (
    <TrackerReadCard
      {...params}
      cells={[
        { label: "Reading", text: formatMeasurementPair(row) },
        { label: "Pulse", text: formatPulse(row) },
        { label: "Measured", text: formatTrackerMeasuredAt(row.measuredAt) },
      ]}
      detailFields={toBloodPressureReadingDetailFields(row, resolveRowWriter)}
      detailLabel="Attribution"
      notes={row.notes}
      rowLabel="Reading"
    />
  );
}
