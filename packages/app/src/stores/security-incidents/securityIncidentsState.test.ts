import { expect, test } from "bun:test";
import type { SecurityIncident } from "@tearleads/client-sdk";
import {
  INITIAL_SECURITY_INCIDENTS_STATE,
  type SecurityIncidentsEvent,
  type SecurityIncidentsState,
  transitionSecurityIncidents,
} from "./securityIncidentsState";

const incident: SecurityIncident = {
  code: "rollback",
  detectedAt: "2026-12-11T00:00:00.000Z",
  evidenceHashes: {},
  id: "incident_v1_a",
  lastDetectedAt: "2026-12-11T00:00:00.000Z",
  objectId: "document-1",
  objectKind: "document",
  occurrenceCount: 1,
  operation: "document.sync",
  organizationId: null,
  trustDomain: null,
};

function run(
  events: ReadonlyArray<SecurityIncidentsEvent>,
  from: SecurityIncidentsState = INITIAL_SECURITY_INCIDENTS_STATE,
): SecurityIncidentsState {
  return events.reduce(transitionSecurityIncidents, from);
}

test("a finished read settles the ledger, or marks it unavailable without a database", () => {
  expect(
    run([
      { requestId: 1, type: "scope-changed" },
      { incidents: [incident], requestId: 1, type: "read-finished" },
    ]),
  ).toEqual({ incidents: [incident], requestId: 1, status: "ready" });
  expect(
    run([
      { requestId: 1, type: "scope-changed" },
      { incidents: null, requestId: 1, type: "read-finished" },
    ]),
  ).toEqual({ requestId: 1, status: "unavailable" });
});

test("only the newest read settles the state", () => {
  const state = run([
    { requestId: 1, type: "scope-changed" },
    { requestId: 2, type: "read-requested" },
    { incidents: [], requestId: 2, type: "read-finished" },
    // The first read resolves late with an older ledger.
    { incidents: [incident], requestId: 1, type: "read-finished" },
  ]);
  expect(state).toEqual({ incidents: [], requestId: 2, status: "ready" });
});

test("a failed read keeps shown incidents and leaves a first load unavailable", () => {
  const ready = run([
    { requestId: 1, type: "scope-changed" },
    { incidents: [incident], requestId: 1, type: "read-finished" },
  ]);
  expect(
    run(
      [
        { requestId: 2, type: "read-requested" },
        { requestId: 2, type: "read-failed" },
      ],
      ready,
    ),
  ).toEqual({ incidents: [incident], requestId: 2, status: "ready" });
  expect(
    run([
      { requestId: 1, type: "scope-changed" },
      { requestId: 1, type: "read-failed" },
    ]),
  ).toEqual({ requestId: 1, status: "unavailable" });
});

test("a scope change forgets the previous identity's incidents", () => {
  const ready = run([
    { requestId: 1, type: "scope-changed" },
    { incidents: [incident], requestId: 1, type: "read-finished" },
  ]);
  expect(run([{ requestId: 2, type: "scope-changed" }], ready)).toEqual({
    requestId: 2,
    status: "loading",
  });
});
