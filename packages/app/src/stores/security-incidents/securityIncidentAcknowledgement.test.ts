import { afterEach, expect, test } from "bun:test";
import {
  clearSecurityIncidentAcknowledgement,
  getLatestSecurityIncidentDetection,
  listUnacknowledgedSecurityIncidents,
  loadSecurityIncidentAcknowledgement,
  saveSecurityIncidentAcknowledgement,
} from "./securityIncidentAcknowledgement";

afterEach(() => {
  localStorage.clear();
});

const earlier = { id: "earlier", lastDetectedAt: "2026-12-01T10:00:00.000Z" };
const later = { id: "later", lastDetectedAt: "2026-12-02T10:00:00.000Z" };

test("an identity's dismissal round-trips and is cleared with its data", () => {
  expect(loadSecurityIncidentAcknowledgement("identity-a")).toBeNull();
  saveSecurityIncidentAcknowledgement(
    "identity-a",
    Date.parse(later.lastDetectedAt),
  );
  expect(loadSecurityIncidentAcknowledgement("identity-a")).toBe(
    Date.parse(later.lastDetectedAt),
  );
  // Each identity keeps its own dismissal.
  expect(loadSecurityIncidentAcknowledgement("identity-b")).toBeNull();

  clearSecurityIncidentAcknowledgement("identity-a");
  expect(loadSecurityIncidentAcknowledgement("identity-a")).toBeNull();
});

test("an unreadable stored dismissal counts as none", () => {
  localStorage.setItem(
    "tearleads.security-incidents.acknowledged:v1:identity-a",
    "not a time",
  );
  expect(loadSecurityIncidentAcknowledgement("identity-a")).toBeNull();
});

test("only detections after the dismissal are unacknowledged", () => {
  const incidents = [later, earlier];
  expect(getLatestSecurityIncidentDetection(incidents)).toBe(
    Date.parse(later.lastDetectedAt),
  );
  expect(getLatestSecurityIncidentDetection([])).toBeNull();

  expect(listUnacknowledgedSecurityIncidents(incidents, null)).toEqual(
    incidents,
  );
  expect(
    listUnacknowledgedSecurityIncidents(
      incidents,
      Date.parse(earlier.lastDetectedAt),
    ),
  ).toEqual([later]);
  expect(
    listUnacknowledgedSecurityIncidents(
      incidents,
      Date.parse(later.lastDetectedAt),
    ),
  ).toEqual([]);
});
