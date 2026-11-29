import { expect, test } from "bun:test";
import {
  emptyHttpTraffic,
  type HttpWireTraffic,
} from "../inProcess/httpCounterProxy";
import { emptyTraffic } from "../inProcess/postgresWire";
import type { ReloadMeasurement } from "./measureReload";
import { requestCounts } from "./requestCounts";
import { formatReload, summarizeReloads } from "./summary";

function reload(
  overrides: Partial<ReloadMeasurement> & Pick<ReloadMeasurement, "reload">,
): ReloadMeasurement {
  return {
    documents: 100,
    folders: 10,
    sample: 1,
    settledMs: 300,
    requests: 10,
    byRoute: [],
    http: emptyHttpTraffic(),
    database: { ...emptyTraffic(), statements: 40 },
    localSql: { calls: 200, durationMs: 12 },
    ...overrides,
  };
}

/** Wire traffic of one request per route, with these response bytes. */
function wire(responseBytesByRoute: Record<string, number>): HttpWireTraffic {
  const routes = Object.entries(responseBytesByRoute);
  return {
    requests: routes.length,
    conflicts: 0,
    requestBytes: 0,
    responseBytes: routes.reduce((sum, [, bytes]) => sum + bytes, 0),
    byRoute: Object.fromEntries(
      routes.map(([route, responseBytes]) => [
        route,
        { count: 1, conflicts: 0, requestBytes: 0, responseBytes },
      ]),
    ),
  };
}

test("request counts merge a route's scopes and sort largest first", () => {
  const endpoint = (method: string, path: string, total: number) => ({
    method,
    path,
    total,
    inFlight: 0,
    succeeded: total,
    failed: 0,
    cancelled: 0,
    duration: null,
    serverDuration: null,
    databaseDuration: null,
  });
  expect(
    requestCounts([
      endpoint("POST", "/documents/{documentId}/sync", 1),
      endpoint("GET", "/containers/{containerId}/writer-projection", 2),
      endpoint("POST", "/containers/parent-lanes/query", 2),
      endpoint("POST", "/documents/{documentId}/sync", 2),
    ]),
  ).toEqual([
    { route: "POST /documents/{documentId}/sync", count: 3 },
    { route: "GET /containers/{containerId}/writer-projection", count: 2 },
    { route: "POST /containers/parent-lanes/query", count: 2 },
  ]);
});

test("summaries keep first and settled reloads of a size apart", () => {
  const summary = summarizeReloads([
    reload({
      reload: "first",
      requests: 101,
      settledMs: 3_000,
      byRoute: [
        { route: "GET /documents/{documentId}/writer-projection", count: 90 },
      ],
    }),
    reload({
      reload: "settled",
      sample: 1,
      requests: 10,
      settledMs: 300,
      http: wire({
        "POST /containers/documents/query": 64_000,
        "POST /containers/parent-lanes/query": 1_700,
      }),
    }),
    reload({
      reload: "settled",
      sample: 2,
      requests: 12,
      settledMs: 500,
      byRoute: [{ route: "POST /containers/parent-lanes/query", count: 4 }],
      http: wire({
        "POST /containers/documents/query": 64_640,
        "POST /containers/parent-lanes/query": 1_695,
      }),
    }),
    reload({
      reload: "settled",
      sample: 3,
      requests: 10,
      settledMs: 400,
      byRoute: [{ route: "POST /containers/parent-lanes/query", count: 3 }],
      http: wire({ "POST /containers/parent-lanes/query": 1_695 }),
    }),
  ]);
  expect(summary).toEqual([
    {
      documents: 100,
      folders: 10,
      reload: "first",
      samples: 1,
      medianRequests: 101,
      maxRequests: 101,
      medianSettledMs: 3_000,
      medianResponseBytes: 0,
      medianStatements: 40,
      medianLocalStatements: 200,
      maxByRoute: [
        { route: "GET /documents/{documentId}/writer-projection", count: 90 },
      ],
      maxResponseBytesByRoute: [],
    },
    {
      documents: 100,
      folders: 10,
      reload: "settled",
      samples: 3,
      medianRequests: 10,
      maxRequests: 12,
      medianSettledMs: 400,
      medianResponseBytes: 65_700,
      medianStatements: 40,
      medianLocalStatements: 200,
      maxByRoute: [{ route: "POST /containers/parent-lanes/query", count: 4 }],
      // Each route's largest sample, so a listing one sample skipped still shows.
      maxResponseBytesByRoute: [
        { route: "POST /containers/documents/query", responseBytes: 64_640 },
        { route: "POST /containers/parent-lanes/query", responseBytes: 1_700 },
      ],
    },
  ]);
  expect(
    formatReload(
      reload({
        reload: "settled",
        sample: 2,
        http: wire({ "POST /containers/documents/query": 64_000 }),
      }),
    ),
  ).toBe(
    "100 notes in 10 folders, settled #2, 10 requests, 64000 response bytes, settled in 300 ms, 40 statements, 200 local statements",
  );
});
