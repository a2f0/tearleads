import type { BloodPressureReadingRow } from "../../../src/document-types/blood-pressure/bloodPressureReadings";
import type { EnvVariableRow } from "../../../src/document-types/env-file/envFileVariables";
import type { TrackerRow } from "../../../src/document-types/shared/tracker/trackerRows";
import type { WeightEntryRow } from "../../../src/document-types/weight/weightEntries";
import { rowWritersByPeer } from "../rowWriters";

type RowOverrides<Row> = Partial<Row> & { id: string };

/** Metadata of a row that records no writer. */
function unattributedMetadata(): Omit<TrackerRow, "id"> {
  return {
    createdAt: "",
    createdBy: "",
    createdByPeer: null,
    updatedAt: "",
    updatedBy: "",
    updatedByPeer: null,
    fieldEditors: {},
  };
}

export function makeReading(
  overrides: RowOverrides<BloodPressureReadingRow>,
): BloodPressureReadingRow {
  return {
    ...unattributedMetadata(),
    systolic: "",
    diastolic: "",
    pulse: "",
    measuredAt: "",
    notes: "",
    ...overrides,
  };
}

export function makeEntry(
  overrides: RowOverrides<WeightEntryRow>,
): WeightEntryRow {
  return {
    ...unattributedMetadata(),
    weight: "",
    unit: "lb",
    measuredAt: "",
    notes: "",
    ...overrides,
  };
}

export function makeVariable(
  overrides: RowOverrides<EnvVariableRow>,
): EnvVariableRow {
  return { ...unattributedMetadata(), key: "", value: "", ...overrides };
}

/** Created by peer 7 and last written by peer 9. */
export const attributedMetadata = {
  createdAt: "2026-07-16T08:00:00.000Z",
  createdBy: "user-alice",
  createdByPeer: "7",
  updatedAt: "2026-07-16T09:00:00.000Z",
  updatedBy: "user-alice",
  updatedByPeer: "9",
} satisfies Partial<TrackerRow>;

/** Peer 7 is user-alice, the local author shown as "you"; peer 9 is user-bob. */
export const attributedResolver = rowWritersByPeer({
  "7": "user-alice",
  "9": "user-bob",
});
