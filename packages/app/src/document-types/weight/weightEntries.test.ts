import { expect, test } from "bun:test";
import type { WeightUnit } from "@tearleads/app-domain/document-types/weight/weightDocumentDefinition";
import { storedRow } from "../../../test/helpers/trackers/memoryDocument";
import { makeEntry } from "../../../test/helpers/trackers/trackerRowFixtures";
import {
  formatWeight,
  formatWeightChange,
  toWeightEntryRows,
} from "./weightEntries";

function entry(weight: string, unit: WeightUnit = "lb") {
  return makeEntry({ id: `e-${weight}-${unit}`, weight, unit });
}

test("a weight renders in the unit its own entry recorded", () => {
  expect(formatWeight(entry("180.5"))).toBe("180.5 lb");
  expect(formatWeight(entry("82", "kg"))).toBe("82 kg");
  expect(formatWeight(entry(""))).toBe("None");
});

test("an entry without a unit of its own reads as the tracker's", () => {
  const rows = [
    storedRow("own", { unit: "lb", weight: "180" }),
    storedRow("none", { weight: "82" }),
  ];
  const entries = toWeightEntryRows(
    rows,
    (_id, _field, stored) => stored,
    "kg",
  );

  expect(entries.map(formatWeight)).toEqual(["180 lb", "82 kg"]);
});

test("change is the signed delta from the previous entry", () => {
  expect(formatWeightChange(entry("179"), entry("180.5"))).toBe("−1.5 lb");
  expect(formatWeightChange(entry("182.25"), entry("180"))).toBe("+2.25 lb");
  expect(formatWeightChange(entry("82", "kg"), entry("82", "kg"))).toBe(
    "±0 kg",
  );
});

test("no change is reported without a previous entry", () => {
  expect(formatWeightChange(entry("180"), undefined)).toBeNull();
});

test("no change is reported across entries recorded in different units", () => {
  // Comparing them would need a conversion, putting a number on screen that
  // nobody actually weighed.
  expect(formatWeightChange(entry("82", "kg"), entry("180", "lb"))).toBeNull();
});

test("no change is reported when either side is not a valid measurement", () => {
  // Number.parseFloat would read "180abc" as 180 and report a bogus delta.
  expect(formatWeightChange(entry("180abc"), entry("180"))).toBeNull();
  expect(formatWeightChange(entry("179"), entry("180abc"))).toBeNull();
  expect(formatWeightChange(entry("8000"), entry("180"))).toBeNull();
  expect(formatWeightChange(entry(""), entry("180"))).toBeNull();
});
