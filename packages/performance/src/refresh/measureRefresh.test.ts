import { expect, test } from "bun:test";
import {
  emptyHttpTraffic,
  type HttpWireTraffic,
} from "../inProcess/httpCounterProxy";
import { emptyTraffic, type PostgresTraffic } from "../inProcess/postgresWire";
import type { OpenedReloadSdk, ReloadOutcome } from "../reload/reloadAccount";
import { measureRefreshes, type RefreshMeasurement } from "./measureRefresh";
import type { RefreshMode } from "./options";
import type { RefreshOutcome } from "./runRefresh";

const LISTING = "POST /containers/documents/query";

/**
 * An account whose refreshes cost one listing of 640 bytes a note. A rebuild
 * shows every note the peer added; a catch-up misses the last one.
 */
function fakeAccount(traffic: PostgresTraffic) {
  const calls: string[] = [];
  let http: HttpWireTraffic = emptyHttpTraffic();
  let documents = 0;
  let folders = 0;
  let shown = 0;
  let unseen = 0;
  const localSql = { calls: 0, durationMs: 0 };
  const refresh = async (
    _target: unknown,
    mode: RefreshMode,
  ): Promise<RefreshOutcome> => {
    calls.push(`${mode} ${documents}`);
    const responseBytes = documents * 640;
    http = {
      requests: http.requests + 1,
      conflicts: 0,
      requestBytes: http.requestBytes + 100,
      responseBytes: http.responseBytes + responseBytes,
      byRoute: {
        [LISTING]: {
          count: (http.byRoute[LISTING]?.count ?? 0) + 1,
          conflicts: 0,
          requestBytes: (http.byRoute[LISTING]?.requestBytes ?? 0) + 100,
          responseBytes:
            (http.byRoute[LISTING]?.responseBytes ?? 0) + responseBytes,
        },
      },
    };
    traffic.statements += 10;
    localSql.calls += 3;
    localSql.durationMs += 1.4;
    const visibleBefore = shown;
    shown += mode === "rebuild" ? unseen : Math.max(0, unseen - 1);
    unseen = 0;
    return {
      settledMs: 50,
      requests: 1,
      byRoute: [{ route: LISTING, count: 1 }],
      visibleBefore,
      visibleAfter: shown,
    };
  };
  const showPeerFolder = async () => {
    calls.push("show");
    shown = Math.min(documents, 10);
  };
  const account = {
    folders: () => folders,
    localSql: () => ({ ...localSql }),
    running: (): OpenedReloadSdk => {
      throw new Error("The fake refresh never reads the SDK.");
    },
    quiet: () => {
      throw new Error("The fake refresh never waits.");
    },
    async grow(count: number, perFolder: number) {
      calls.push(`grow ${count} by ${perFolder}`);
      documents = Math.max(documents, count);
      folders = Math.ceil(count / perFolder);
    },
    async reload(): Promise<ReloadOutcome> {
      calls.push(`reload ${documents}`);
      return { settledMs: 1, requests: 0, byRoute: [] };
    },
    async peerEdit(count: number) {
      calls.push(`peerEdit ${count}`);
      documents += count;
      unseen += count;
    },
    peerFolder: () => "folder-1",
  };
  return { account, calls, http: () => http, refresh, showPeerFolder };
}

test("each size grows, reloads once, then measures quiet and peer-edited refreshes per mode", async () => {
  const traffic = emptyTraffic();
  traffic.statements = 100;
  const { account, calls, http, refresh, showPeerFolder } =
    fakeAccount(traffic);
  const measured: RefreshMeasurement[] = [];
  const grown: number[] = [];
  await measureRefreshes({
    account,
    options: {
      documents: [10, 40],
      perFolder: 10,
      samples: 2,
      peerEdits: 3,
      modes: ["catch-up", "rebuild"],
    },
    refresh,
    showPeerFolder,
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
    "show",
    "catch-up 10",
    "rebuild 10",
    "catch-up 10",
    "rebuild 10",
    "peerEdit 3",
    "catch-up 13",
    "peerEdit 3",
    "rebuild 16",
    "grow 40 by 10",
    "reload 40",
    "show",
    "catch-up 40",
    "rebuild 40",
    "catch-up 40",
    "rebuild 40",
    "peerEdit 3",
    "catch-up 43",
    "peerEdit 3",
    "rebuild 46",
  ]);
  expect(grown).toEqual([10, 40]);
  expect(
    measured.map((m) => [m.documents, m.mode, m.state, m.sample, m.recovered]),
  ).toEqual([
    [10, "catch-up", "quiet", 1, true],
    [10, "rebuild", "quiet", 1, true],
    [10, "catch-up", "quiet", 2, true],
    [10, "rebuild", "quiet", 2, true],
    [13, "catch-up", "peer-edited", 1, false],
    [16, "rebuild", "peer-edited", 1, true],
    [40, "catch-up", "quiet", 1, true],
    [40, "rebuild", "quiet", 1, true],
    [40, "catch-up", "quiet", 2, true],
    [40, "rebuild", "quiet", 2, true],
    [43, "catch-up", "peer-edited", 1, false],
    [46, "rebuild", "peer-edited", 1, true],
  ]);
  // Each refresh's own database, local and wire work, not running totals.
  for (const measurement of measured) {
    expect(measurement.database.statements).toBe(10);
    expect(measurement.localSql).toEqual({ calls: 3, durationMs: 1 });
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
});

test("no peer edits measures only quiet refreshes of the chosen modes", async () => {
  const { account, calls, http, refresh, showPeerFolder } = fakeAccount(
    emptyTraffic(),
  );
  const measured: RefreshMeasurement[] = [];
  await measureRefreshes({
    account,
    options: {
      documents: [10],
      perFolder: 10,
      samples: 1,
      peerEdits: 0,
      modes: ["rebuild"],
    },
    refresh,
    showPeerFolder,
    traffic: emptyTraffic,
    http,
    measured: async (measurement) => {
      measured.push(measurement);
    },
  });
  expect(calls).toEqual(["grow 10 by 10", "reload 10", "show", "rebuild 10"]);
  expect(measured.map((m) => [m.mode, m.state])).toEqual([
    ["rebuild", "quiet"],
  ]);
});

test("a failed refresh stops the run", async () => {
  const { account, http, showPeerFolder } = fakeAccount(emptyTraffic());
  const measured: RefreshMeasurement[] = [];
  await expect(
    measureRefreshes({
      account,
      options: {
        documents: [10],
        perFolder: 10,
        samples: 1,
        peerEdits: 0,
        modes: ["catch-up"],
      },
      refresh: async () => {
        throw new Error("Container tree listing was unavailable");
      },
      showPeerFolder,
      traffic: emptyTraffic,
      http,
      measured: async (measurement) => {
        measured.push(measurement);
      },
    }),
  ).rejects.toThrow("Container tree listing was unavailable");
  expect(measured).toEqual([]);
});
