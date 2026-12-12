import { expect, test } from "bun:test";
import { formatSecurityIncidentSection } from "./securityIncidentReport";

test("copies each incident's codes and UUIDs, redacting other identifiers and evidence", () => {
  const section = formatSecurityIncidentSection({
    incidents: [
      {
        code: "hash_mismatch",
        detectedAt: "2026-12-10T00:00:00.000Z",
        evidenceHashes: { manifest: "secret-hash" },
        id: "incident_v1_a",
        lastDetectedAt: "2026-12-11T00:00:00.000Z",
        objectId: "1f0b6c56-8a4e-4c1b-9a2d-3e5f6a7b8c9d",
        objectKind: "container",
        occurrenceCount: 3,
        operation: "container.destination.verify",
        organizationId: "not-a-uuid",
        trustDomain: null,
      },
    ],
    requestId: 1,
    status: "ready",
  }).join("\n");

  expect(section).toContain("## Security Incidents");
  expect(section).toContain(
    "| hash_mismatch | container.destination.verify | container | 1f0b6c56-8a4e-4c1b-9a2d-3e5f6a7b8c9d | [redacted] | 2026-12-10T00:00:00.000Z | 2026-12-11T00:00:00.000Z | 3 |",
  );
  expect(section).not.toContain("secret-hash");
});

test("says why a ledger has no rows", () => {
  expect(
    formatSecurityIncidentSection({
      incidents: [],
      requestId: 1,
      status: "ready",
    }),
  ).toContain("_No security incidents recorded._");
  expect(
    formatSecurityIncidentSection({ requestId: 1, status: "unavailable" }),
  ).toContain(
    "_The local database is not ready, so security incidents are unavailable._",
  );
});
