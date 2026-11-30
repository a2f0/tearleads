import { expect, test } from "bun:test";
import {
  emptyHttpTraffic,
  type HttpWireTraffic,
} from "../inProcess/httpCounterProxy";
import { emptyTraffic } from "../inProcess/postgresWire";
import type { ColdPullOutcome } from "./coldPull";
import {
  type HydrationMeasurement,
  measureHydrations,
} from "./measureHydration";
import { formatHydration, summarizeHydrations } from "./summary";

const SYNC = "POST /documents/{documentId}/sync";

/** A pull that costs three requests a folder, two of them in series. */
function outcome(
  folders: number,
  totalMs: number,
  documents = 0,
): ColdPullOutcome {
  return {
    folders,
    documents,
    totalMs,
    phases: {
      signIn: { durationMs: 5, requests: 2 },
      list: { durationMs: 20, requests: folders },
      metadata: { durationMs: totalMs - 25, requests: folders * 2 },
    },
    requests: folders * 3,
    waitingMs: totalMs - 10,
    byRoute: [
      { route: SYNC, count: folders, peakInFlight: 1, waitingMs: totalMs - 30 },
    ],
    peakInFlight: 4,
    serialRequests: folders * 2,
    localSql: {
      calls: folders * 150,
      durationMs: 12,
      attribution: {
        top: [],
        mutations: folders,
        maxMutationHoldMs: 1,
        maxStatementsPerMutation: 9,
      },
    },
  };
}

async function measure(samples: number, sizes: readonly number[]) {
  const calls: string[] = [];
  const traffic = emptyTraffic();
  let http: HttpWireTraffic = emptyHttpTraffic();
  let grownTo = 0;
  let pulls = 0;
  const measurements: HydrationMeasurement[] = [];
  const keyPackage = Symbol("keys");
  await measureHydrations({
    account: {
      async grow(size, fanout, docsPerFolder = 0) {
        calls.push(`grow ${size} by ${fanout} (${docsPerFolder})`);
        grownTo = size;
      },
      async keyPackage() {
        calls.push("keys");
        return keyPackage;
      },
    },
    options: { folders: sizes, fanout: 10, samples },
    pull: async (keys, expectedFolders, expectedDocuments) => {
      expect(keys).toBe(keyPackage);
      expect(expectedFolders).toBe(grownTo);
      expect(expectedDocuments).toBe(0);
      calls.push(`pull ${expectedFolders}`);
      pulls += 1;
      traffic.statements += expectedFolders * 70;
      traffic.bytesReturned += expectedFolders * 8000;
      http = {
        ...http,
        requests: http.requests + expectedFolders * 3,
        responseBytes: http.responseBytes + expectedFolders * 1000,
      };
      return outcome(expectedFolders, 100 * pulls);
    },
    traffic: () => ({ ...traffic }),
    http: () => http,
    grown: (folders, docs) => calls.push(`grown ${folders}:${docs}`),
    measured: async (measurement) => {
      measurements.push(measurement);
    },
  });
  return { calls, measurements };
}

test("each size is grown once and pulled once per sample", async () => {
  const { calls, measurements } = await measure(2, [20, 50]);
  expect(calls).toEqual([
    "keys",
    "grow 20 by 10 (0)",
    "grown 20:0",
    "pull 20",
    "pull 20",
    "grow 50 by 10 (0)",
    "grown 50:0",
    "pull 50",
    "pull 50",
  ]);
  expect(measurements.map((m) => [m.folders, m.sample])).toEqual([
    [20, 1],
    [20, 2],
    [50, 1],
    [50, 2],
  ]);
  expect(measurements.map((m) => m.database.statements)).toEqual([
    1400, 1400, 3500, 3500,
  ]);
  expect(measurements.map((m) => m.database.bytesReturned)).toEqual([
    160_000, 160_000, 400_000, 400_000,
  ]);
  expect(measurements.map((m) => m.http.responseBytes)).toEqual([
    20_000, 20_000, 50_000, 50_000,
  ]);
});

test("the summary gives medians per size and requests per folder", async () => {
  const { measurements } = await measure(3, [50]);
  expect(summarizeHydrations(measurements)).toEqual([
    {
      folders: 50,
      documents: 0,
      samples: 3,
      medianRequests: 150,
      requestsPerFolder: 3,
      medianSerialRequests: 100,
      maxPeakInFlight: 4,
      medianTotalMs: 200,
      medianListMs: 20,
      medianMetadataMs: 175,
      medianWaitingMs: 190,
      medianResponseBytes: 50_000,
      medianStatements: 3500,
      medianPgBytesReturned: 400_000,
      medianLocalStatements: 7500,
      maxByRoute: [{ route: SYNC, count: 50 }],
    },
  ]);
  const [first] = measurements;
  if (!first) throw new Error("No measurement.");
  expect(formatHydration(first)).toBe(
    "50 folders #1, 150 requests, 100 in series, at most 4 at once, idle in 100 ms (list 20, metadata 75; 90 waiting on requests), 3500 statements, 400000 PG bytes, 7500 local statements",
  );
});

test("forwards expectedDocuments, records apiSql, and finishes apiStatements when pull fails", async () => {
  let finished = 0;
  const measurements: HydrationMeasurement[] = [];
  const fakeSql = {
    statements: 12,
    txStatements: 10,
    transactions: 2,
    lockHoldStatements: 1,
    sameKeyRepeats: 0,
    pureReadRepeats: 0,
    truncated: false,
    top: [],
    routes: [],
  };
  await measureHydrations({
    account: {
      grow: async () => undefined,
      documents: () => 16,
      keyPackage: async () => "k",
    },
    options: { folders: [12], fanout: 4, samples: 1, documentsPerFolder: 2 },
    traffic: emptyTraffic,
    http: emptyHttpTraffic,
    apiStatements: () => ({
      finish: () => {
        finished += 1;
        return fakeSql;
      },
    }),
    pull: async (_key, expectedFolders, expectedDocuments) => {
      expect(expectedFolders).toBe(12);
      expect(expectedDocuments).toBe(16);
      return outcome(12, 80, 16);
    },
    measured: async (m) => {
      measurements.push(m);
    },
  });
  expect(finished).toBe(1);
  expect(measurements[0]?.apiSql).toEqual(fakeSql);
  expect(measurements[0]?.documents).toBe(16);
  expect(formatHydration(measurements[0] as HydrationMeasurement)).toContain(
    "12 folders + 16 docs #1",
  );

  let failFinished = 0;
  await expect(
    measureHydrations({
      account: { grow: async () => undefined, keyPackage: async () => "k" },
      options: { folders: [12], fanout: 4, samples: 1 },
      traffic: emptyTraffic,
      http: emptyHttpTraffic,
      apiStatements: () => ({
        finish: () => {
          failFinished += 1;
          return fakeSql;
        },
      }),
      pull: async () => {
        throw new Error("pull failed");
      },
      measured: async () => undefined,
    }),
  ).rejects.toThrow("pull failed");
  expect(failFinished).toBe(1);
});
