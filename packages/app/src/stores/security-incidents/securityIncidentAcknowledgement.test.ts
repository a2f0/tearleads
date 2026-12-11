import { afterEach, expect, test } from "bun:test";
import {
  clearSecurityIncidentAcknowledgement,
  listUnacknowledgedSecurityIncidents,
  loadSecurityIncidentAcknowledgement,
  saveSecurityIncidentAcknowledgement,
} from "./securityIncidentAcknowledgement";

afterEach(() => {
  localStorage.clear();
});

const STORAGE_KEY = "tearleads.security-incidents.acknowledged:v1:identity-a";
const FIRST_DETECTED = "2026-12-01T10:00:00.000Z";

test("an identity's dismissal round-trips and is cleared with its data", () => {
  expect(loadSecurityIncidentAcknowledgement("identity-a").size).toBe(0);
  saveSecurityIncidentAcknowledgement("identity-a", [
    { detectedAt: FIRST_DETECTED, id: "rollback", occurrenceCount: 2 },
  ]);
  expect([...loadSecurityIncidentAcknowledgement("identity-a")]).toEqual([
    ["rollback", { count: 2, detectedAt: FIRST_DETECTED }],
  ]);
  // Each identity keeps its own dismissal.
  expect(loadSecurityIncidentAcknowledgement("identity-b").size).toBe(0);

  clearSecurityIncidentAcknowledgement("identity-a");
  expect(loadSecurityIncidentAcknowledgement("identity-a").size).toBe(0);
});

test("an unreadable stored dismissal counts as none", () => {
  for (const stored of ["not json", "[1,2]", "null"]) {
    localStorage.setItem(STORAGE_KEY, stored);
    expect(loadSecurityIncidentAcknowledgement("identity-a").size).toBe(0);
  }
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({
      bareCount: 3,
      kept: [3, FIRST_DETECTED],
      noTime: [3, 7],
      zero: [0, FIRST_DETECTED],
    }),
  );
  expect([...loadSecurityIncidentAcknowledgement("identity-a")]).toEqual([
    ["kept", { count: 3, detectedAt: FIRST_DETECTED }],
  ]);
});

test("new incidents and new occurrences stay raised, whatever their times", () => {
  const seen = saveSecurityIncidentAcknowledgement("identity-a", [
    { detectedAt: FIRST_DETECTED, id: "rollback", occurrenceCount: 1 },
  ]);
  const repeated = {
    detectedAt: FIRST_DETECTED,
    id: "rollback",
    lastDetectedAt: "2026-12-02T10:00:00.000Z",
    occurrenceCount: 2,
  };
  // Detected before the dismissal but written after it, as a buffered
  // incident is once its database opens.
  const delayed = {
    detectedAt: "2026-11-01T10:00:00.000Z",
    id: "hash-mismatch",
    lastDetectedAt: "2026-11-01T10:00:00.000Z",
    occurrenceCount: 1,
  };
  const dismissed = {
    detectedAt: FIRST_DETECTED,
    id: "rollback",
    lastDetectedAt: "2030-01-01T10:00:00.000Z",
    occurrenceCount: 1,
  };

  expect(listUnacknowledgedSecurityIncidents([dismissed], seen)).toEqual([]);
  expect(
    listUnacknowledgedSecurityIncidents([repeated, delayed], seen),
  ).toEqual([repeated, delayed]);
  expect(listUnacknowledgedSecurityIncidents([delayed], new Map())).toEqual([
    delayed,
  ]);
});

test("a dismissal does not cover an incident the ledger recorded afresh", () => {
  const seen = saveSecurityIncidentAcknowledgement("identity-a", [
    { detectedAt: FIRST_DETECTED, id: "rollback", occurrenceCount: 3 },
  ]);
  // The same incident id after retention evicted its row, or after a logout
  // wiped the database but not the dismissal: its count starts over.
  const recordedAfresh = {
    detectedAt: "2026-12-05T10:00:00.000Z",
    id: "rollback",
    occurrenceCount: 1,
  };
  expect(listUnacknowledgedSecurityIncidents([recordedAfresh], seen)).toEqual([
    recordedAfresh,
  ]);
});
