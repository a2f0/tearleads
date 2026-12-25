import { expect, test } from "bun:test";
import { latestIso } from "./web";

test("latestIso returns the latest timestamp wherever it stands", () => {
  const older = "2026-12-01T09:00:00.000Z";
  const newer = "2026-12-24T09:00:00.000Z";
  expect(latestIso(older)).toBe(older);
  expect(latestIso(older, newer)).toBe(newer);
  expect(latestIso(newer, older)).toBe(newer);
  expect(latestIso(older, newer, older)).toBe(newer);
});
