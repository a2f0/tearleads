import { expect, test } from "bun:test";
import {
  emptyHttpTraffic,
  type HttpWireTraffic,
} from "../inProcess/httpCounterProxy";
import { emptyTraffic, type PostgresTraffic } from "../inProcess/postgresWire";
import { measureReloads, type ReloadMeasurement } from "./measureReload";
import type { ReloadOutcome } from "./reloadAccount";

const LISTING = "POST /containers/documents/query";

/** An account whose reloads cost one request per folder. */
function fakeAccount(traffic: PostgresTraffic) {
  const calls: string[] = [];
  // The wire totals so far: one listing of 640 bytes a note per reload.
  let http: HttpWireTraffic = emptyHttpTraffic();
  let documents = 0;
  let folders = 0;
  const localSql = { calls: 0, durationMs: 0 };
  return {
    calls,
    http: () => http,
    account: {
      folders: () => folders,
      localSql: () => ({ ...localSql }),
      async grow(count: number, perFolder: number) {
        calls.push(`grow ${count} by ${perFolder}`);
        documents = count;
        folders = Math.ceil(count / perFolder);
      },
      async reload(): Promise<ReloadOutcome> {
        calls.push(`reload ${documents}`);
        const listed = http.byRoute[LISTING];
        const responseBytes = documents * 640;
        http = {
          requests: http.requests + 1,
          conflicts: 0,
          requestBytes: http.requestBytes + 100,
          responseBytes: http.responseBytes + responseBytes,
          byRoute: {
            [LISTING]: {
              count: (listed?.count ?? 0) + 1,
              conflicts: 0,
              requestBytes: (listed?.requestBytes ?? 0) + 100,
              responseBytes: (listed?.responseBytes ?? 0) + responseBytes,
            },
          },
        };
        traffic.statements += 10;
        localSql.calls += 3;
        localSql.durationMs += 1.4;
        return {
          settledMs: 50,
          requests: folders,
          byRoute: [
            { route: "POST /containers/parent-lanes/query", count: folders },
          ],
        };
      },
    },
  };
}

test("each size grows once, then reloads first and then settled", async () => {
  const traffic = emptyTraffic();
  traffic.statements = 100;
  const { account, calls, http } = fakeAccount(traffic);
  const measured: ReloadMeasurement[] = [];
  const grown: number[] = [];
  await measureReloads({
    account,
    options: { documents: [10, 40], perFolder: 10, samples: 2 },
    traffic: () => ({ ...traffic }),
    http,
    grown: (documents) => grown.push(documents),
    measured: async (measurement) => {
      measured.push(measurement);
    },
  });
  expect(calls).toEqual([
    "grow 10 by 10",
    "reload 10",
    "reload 10",
    "reload 10",
    "grow 40 by 10",
    "reload 40",
    "reload 40",
    "reload 40",
  ]);
  expect(grown).toEqual([10, 40]);
  expect(
    measured.map((m) => [m.documents, m.folders, m.reload, m.sample]),
  ).toEqual([
    [10, 1, "first", 1],
    [10, 1, "settled", 1],
    [10, 1, "settled", 2],
    [40, 4, "first", 1],
    [40, 4, "settled", 1],
    [40, 4, "settled", 2],
  ]);
  // Each reload's own database and local work, not the running totals.
  for (const measurement of measured) {
    expect(measurement.database.statements).toBe(10);
    expect(measurement.localSql).toEqual({ calls: 3, durationMs: 1 });
    // And its own bytes on the wire, by route.
    const responseBytes = measurement.documents * 640;
    expect(measurement.http).toEqual({
      requests: 1,
      conflicts: 0,
      requestBytes: 100,
      responseBytes,
      byRoute: {
        [LISTING]: { count: 1, conflicts: 0, requestBytes: 100, responseBytes },
      },
    });
  }
  expect(measured.at(-1)?.requests).toBe(4);
});

test("runs peer edits and measures a peer-edited reload when requested", async () => {
  const traffic = emptyTraffic();
  const { account, calls, http } = fakeAccount(traffic);
  const peerAccount = {
    ...account,
    async peerEdit(count: number) {
      calls.push(`peerEdit ${count}`);
    },
  };
  const measured: ReloadMeasurement[] = [];
  await measureReloads({
    account: peerAccount,
    options: {
      documents: [10],
      perFolder: 10,
      samples: 1,
      ackDelayMs: 200,
      peerEdits: 3,
    },
    traffic: () => ({ ...traffic }),
    http,
    measured: async (measurement) => {
      measured.push(measurement);
    },
  });
  expect(calls).toEqual([
    "grow 10 by 10",
    "reload 10",
    "reload 10",
    "peerEdit 3",
    "reload 10",
  ]);
  expect(measured.map((m) => [m.documents, m.reload])).toEqual([
    [10, "first"],
    [10, "settled"],
    [13, "peer-edited"],
  ]);
});

test("a failed reload stops the run", async () => {
  const { account } = fakeAccount(emptyTraffic());
  account.reload = async () => {
    throw new Error("The reload did not settle.");
  };
  const measured: ReloadMeasurement[] = [];
  await expect(
    measureReloads({
      account,
      options: { documents: [10], perFolder: 10, samples: 1 },
      traffic: emptyTraffic,
      http: emptyHttpTraffic,
      measured: async (measurement) => {
        measured.push(measurement);
      },
    }),
  ).rejects.toThrow("The reload did not settle.");
  expect(measured).toEqual([]);
});
