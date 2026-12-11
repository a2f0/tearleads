import { DocumentValueKind } from "@tearleads/core";
import {
  projectDocumentWithRust,
  validateDocumentValueWithRust,
} from "../../utils/rustDocumentProjector";
import type { AppDocumentProjectorDefinition } from "../types";

export const WEIGHT_DOCUMENT_KIND = "weight";
// The tracker name lives in a flat structured field (not the row list).
export const WEIGHT_TRACKER_NAME_FIELD = "trackerName";
// Row-field keys for a weight entry in the document's first-class row list.
export const WEIGHT_MEASUREMENT_FIELD = "weight";
export const WEIGHT_MEASURED_AT_FIELD = "measuredAt";
export const WEIGHT_NOTES_FIELD = "notes";
// Each entry records the unit it was captured in, and the tracker carries the
// unit new entries are seeded with. They share a key because they are separate
// namespaces (structured fields vs. row fields) holding the same kind of value.
//
// The unit belongs on the entry, not only on the tracker: a tracker-wide unit is
// an invariant no client can hold. Two peers editing offline can each pick a
// unit and log entries; the merge keeps both rows but only one winning unit
// field, and the losing peer's weights would silently change meaning. An entry
// that carries its own unit always reads as what was recorded.
export const WEIGHT_UNIT_FIELD = "unit";
// Shown for a tracker that was never named — the document type's own name rather
// than a generic "Untitled …" placeholder.
const WEIGHT_DEFAULT_TITLE = "Weight Tracker";

export const WEIGHT_UNITS = ["lb", "kg"] as const;
export type WeightUnit = (typeof WEIGHT_UNITS)[number];
// A tracker that predates a unit choice, or arrives from a peer without one,
// reads as pounds rather than as an error.
const WEIGHT_DEFAULT_UNIT: WeightUnit = "lb";

export function isValidWeightMeasurement(value: string): boolean {
  return validateDocumentValueWithRust(
    DocumentValueKind.WEIGHT_MEASUREMENT,
    value,
  ).valid;
}

function isWeightUnit(value: string): value is WeightUnit {
  return WEIGHT_UNITS.some((unit) => unit === value);
}

// Falls back rather than raising: an unrecognized unit is a display concern, and
// the projector reports it as a validation issue separately.
export function toWeightUnit(value: string | undefined): WeightUnit {
  const trimmed = (value ?? "").trim();
  return isWeightUnit(trimmed) ? trimmed : WEIGHT_DEFAULT_UNIT;
}

export const weightDocumentProjectorDefinition: AppDocumentProjectorDefinition =
  {
    createLabel: "Weight",
    kind: WEIGHT_DOCUMENT_KIND,
    label: "weight tracker",
    project: projectDocumentWithRust,
    searchAliases: ["trackers"],
    untitledTitle: WEIGHT_DEFAULT_TITLE,
  };
