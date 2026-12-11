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

test("an identity's dismissal round-trips and is cleared with its data", () => {
  expect(loadSecurityIncidentAcknowledgement("identity-a").size).toBe(0);
  saveSecurityIncidentAcknowledgement("identity-a", [
    { id: "rollback", occurrenceCount: 2 },
  ]);
  expect([...loadSecurityIncidentAcknowledgement("identity-a")]).toEqual([
    ["rollback", 2],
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
  localStorage.setItem(STORAGE_KEY, '{"kept":3,"zero":0,"text":"2"}');
  expect([...loadSecurityIncidentAcknowledgement("identity-a")]).toEqual([
    ["kept", 3],
  ]);
});

test("new incidents and new occurrences stay raised, whatever their times", () => {
  const seen = saveSecurityIncidentAcknowledgement("identity-a", [
    { id: "rollback", occurrenceCount: 1 },
  ]);
  const repeated = {
    id: "rollback",
    lastDetectedAt: "2026-12-02T10:00:00.000Z",
    occurrenceCount: 2,
  };
  // Detected before the dismissal but written after it, as a buffered
  // incident is once its database opens.
  const delayed = {
    id: "hash-mismatch",
    lastDetectedAt: "2026-11-01T10:00:00.000Z",
    occurrenceCount: 1,
  };
  const dismissed = {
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
