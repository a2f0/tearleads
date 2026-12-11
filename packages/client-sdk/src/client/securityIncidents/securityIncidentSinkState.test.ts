import { expect, test } from "bun:test";
import type { ExecSql } from "../../data/sqlite/sqlSchema";
import {
  INITIAL_SECURITY_INCIDENT_SINK_STATE,
  type SecurityIncidentSinkState,
  transitionSecurityIncidentSink,
} from "./securityIncidentSinkState";

const previousDatabase = (async () => []) as unknown as ExecSql;
const nextDatabase = (async () => []) as unknown as ExecSql;

test("a retire starts a new scope that remembers the open database", () => {
  const retired = transitionSecurityIncidentSink(
    INITIAL_SECURITY_INCIDENT_SINK_STATE,
    { execSql: previousDatabase, type: "retire" },
  );
  expect(retired).toEqual({
    retiredExecSql: previousDatabase,
    scope: 1,
    status: "retired",
  });
  expect(
    transitionSecurityIncidentSink(retired, { execSql: null, type: "retire" }),
  ).toEqual({ retiredExecSql: null, scope: 2, status: "retired" });
});

test("only a database other than the retired one makes the sink active", () => {
  const retired: SecurityIncidentSinkState = {
    retiredExecSql: previousDatabase,
    scope: 3,
    status: "retired",
  };
  expect(
    transitionSecurityIncidentSink(retired, {
      execSql: previousDatabase,
      type: "database-ready",
    }),
  ).toBe(retired);
  expect(
    transitionSecurityIncidentSink(retired, {
      execSql: nextDatabase,
      type: "database-ready",
    }),
  ).toEqual({ scope: 3, status: "active" });
  expect(
    transitionSecurityIncidentSink(INITIAL_SECURITY_INCIDENT_SINK_STATE, {
      execSql: nextDatabase,
      type: "database-ready",
    }),
  ).toBe(INITIAL_SECURITY_INCIDENT_SINK_STATE);
});

test("a disposed sink ignores every later event", () => {
  const disposed = transitionSecurityIncidentSink(
    INITIAL_SECURITY_INCIDENT_SINK_STATE,
    { type: "dispose" },
  );
  expect(disposed).toEqual({ scope: 0, status: "disposed" });
  for (const event of [
    { execSql: nextDatabase, type: "database-ready" },
    { type: "dispose" },
    { execSql: null, type: "retire" },
  ] as const) {
    expect(transitionSecurityIncidentSink(disposed, event)).toBe(disposed);
  }
});
