import { expect, test } from "bun:test";
import { emptyHttpTraffic } from "../inProcess/httpCounterProxy";
import { emptyTraffic } from "../inProcess/postgresWire";
import type { RefreshMeasurement } from "./measureRefresh";
import { formatRefresh, summarizeRefreshes } from "./summary";

function measurement(
  overrides: Partial<RefreshMeasurement> = {},
): RefreshMeasurement {
  return {
    documents: 10,
    folders: 1,
    mode: "catch-up",
    state: "quiet",
    sample: 1,
    settledMs: 100,
    requests: 1,
    byRoute: [{ route: "POST /containers/parent-lanes/query", count: 1 }],
    visibleBefore: 10,
    visibleAfter: 10,
    recovered: true,
    http: { ...emptyHttpTraffic(), responseBytes: 1_500 },
    database: { ...emptyTraffic(), statements: 17 },
    localSql: { calls: 19, durationMs: 2 },
    ...overrides,
  };
}

test("formatRefresh names the mode, the state and an unrecovered refresh", () => {
  expect(formatRefresh(measurement())).toBe(
    "10 notes in 1 folders, catch-up quiet #1, 1 requests, 1500 response bytes, settled in 100 ms, 17 statements, 19 local statements, 10 notes shown in the peer folder",
  );
  expect(
    formatRefresh(
      measurement({
        documents: 13,
        state: "peer-edited",
        visibleAfter: 10,
        recovered: false,
      }),
    ),
  ).toContain("peer-edited #1, 1 requests");
  expect(
    formatRefresh(measurement({ visibleAfter: 12, recovered: false })),
  ).toEndWith("10 then 12 notes shown in the peer folder, missing some");
});

test("summarizeRefreshes groups by size, mode and state", () => {
  const summary = summarizeRefreshes([
    measurement({ requests: 1 }),
    measurement({ requests: 3, sample: 2, recovered: false }),
    measurement({
      mode: "rebuild",
      requests: 10,
      byRoute: [
        { route: "POST /documents/pulls/query", count: 1 },
        { route: "POST /containers/parent-lanes/query", count: 2 },
      ],
    }),
  ]);
  expect(
    summary.map((row) => [
      row.mode,
      row.state,
      row.samples,
      row.medianRequests,
      row.maxRequests,
      row.recovered,
    ]),
  ).toEqual([
    ["catch-up", "quiet", 2, 2, 3, false],
    ["rebuild", "quiet", 1, 10, 10, true],
  ]);
  expect(summary[1]?.maxByRoute).toEqual([
    { route: "POST /containers/parent-lanes/query", count: 2 },
    { route: "POST /documents/pulls/query", count: 1 },
  ]);
});
