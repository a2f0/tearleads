import { expect, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import type { ExportedKeyPackage } from "../inProcess/multiUserDevice";
import {
  assertWholeTree,
  type ColdPullServices,
  coldPull,
  pullTimeoutMs,
  summarizePull,
} from "./coldPull";
import {
  createRequestTimeline,
  type RequestInterval,
  type RequestTimeline,
} from "./requestTimeline";

const VERIFY = "POST /auth/verify";
const PROJECTION = "GET /containers/{containerId}/writer-projection";
const SYNC = "POST /documents/{documentId}/sync";

function interval(
  startedAt: number,
  endedAt: number,
  route: string,
): RequestInterval {
  return { route, startedAt, endedAt };
}

test("a pull's requests are split by the phase that started them", () => {
  const summary = summarizePull({
    marks: { started: 0, signedIn: 10, listed: 40, idle: 100 },
    intervals: [
      interval(2, 9, VERIFY),
      // Two folder proofs fetched together while the tree is listed.
      interval(12, 30, PROJECTION),
      interval(13, 31, PROJECTION),
      // Metadata synced one folder after another.
      interval(41, 60, SYNC),
      interval(61, 99, SYNC),
      // Started as the device went idle: still part of the pull.
      interval(100, 104, SYNC),
    ],
  });
  expect(summary).toEqual({
    totalMs: 100,
    phases: {
      signIn: { durationMs: 10, requests: 1 },
      list: { durationMs: 30, requests: 2 },
      metadata: { durationMs: 60, requests: 3 },
    },
    requests: 6,
    // Every millisecond but the gaps between requests: 2, 3, 10, 1 and 1.
    waitingMs: 87,
    byRoute: [
      { route: SYNC, count: 3, peakInFlight: 1, waitingMs: 61 },
      { route: PROJECTION, count: 2, peakInFlight: 2, waitingMs: 19 },
      { route: VERIFY, count: 1, peakInFlight: 1, waitingMs: 7 },
    ],
    peakInFlight: 2,
    serialRequests: 5,
  });
});

const wholeTree = {
  nodes: [{}, { metadataReady: true }, {}],
  expectedFolders: 3,
  listPendingDownloads: async () => [],
};

test("a whole tree with synced metadata is accepted", async () => {
  await assertWholeTree(wholeTree);
  // A failed download of something other than a folder is not this pull's.
  await assertWholeTree({
    ...wholeTree,
    listPendingDownloads: async () => [
      { objectKind: "document", lastError: "offline" },
      { objectKind: "container", lastError: null },
    ],
  });
});

test("a partial tree is refused, not measured", async () => {
  await expect(
    assertWholeTree({ ...wholeTree, expectedFolders: 4 }),
  ).rejects.toThrow("The new device holds 3 folders, not 4.");
  await expect(
    assertWholeTree({
      ...wholeTree,
      nodes: [{}, { metadataReady: false }, { metadataReady: false }],
    }),
  ).rejects.toThrow("2 folders have no synced metadata.");
  await expect(
    assertWholeTree({
      ...wholeTree,
      listPendingDownloads: async () => [
        { objectKind: "container", lastError: "403 forbidden" },
      ],
    }),
  ).rejects.toThrow("1 folders did not load: 403 forbidden");
  await expect(
    assertWholeTree({
      ...wholeTree,
      expectedDocuments: 4,
      discoveredNotes: 2,
    }),
  ).rejects.toThrow("The new device discovered 2 notes, not 4.");
  await expect(
    assertWholeTree({
      ...wholeTree,
      expectedDocuments: 2,
      discoveredNotes: 2,
      listPendingDownloads: async () => [
        { objectKind: "document", lastError: null },
      ],
    }),
  ).rejects.toThrow("1 documents did not finish downloading: still queued");
});

/** A device whose pull the test scripts, over a database that counts its cleanup. */
function fakeDevice(
  script: {
    readonly login?: boolean;
    readonly nodes?: number;
    readonly summariesByContainer?: ReadonlyMap<
      string,
      ReadonlyArray<{
        readonly documentId: string | null;
        readonly documentKind?: string;
      }>
    >;
    /** Errors the SDK logged during the pull. */
    readonly logged?: readonly string[];
    /** Runs when the folders are listed, to start or fail requests. */
    readonly onRefresh?: (timeline: RequestTimeline) => void;
    /** Resolves each wait for idle, in order; the last repeats. */
    readonly idle?: ReadonlyArray<(timeline: RequestTimeline) => boolean>;
  } = {},
) {
  const timeline = createRequestTimeline();
  const counts = {
    closed: 0,
    connected: 0,
    deviceFirstOpenedBeforeLogin: false,
    disposed: 0,
    idleWaits: 0,
    loggedIn: false,
    sqlFinished: 0,
  };
  const attribution = {
    top: [],
    mutations: 4,
    maxMutationHoldMs: 1.5,
    maxStatementsPerMutation: 9,
  };
  const nodes = Array.from({ length: script.nodes ?? 3 }, () => ({}));
  const treeStore = {
    updateRuntime: () => undefined,
    getSnapshot: () => ({ ready: true, nodes }),
    refresh: async () => {
      timeline.begin(PROJECTION)("succeeded");
      script.onRefresh?.(timeline);
      return true;
    },
  };
  const sdk = {
    identity: { importKeyPackage: async () => undefined },
    session: {
      login: async () => {
        counts.loggedIn = true;
        timeline.begin(VERIFY)("succeeded");
        return script.login ?? true;
      },
    },
    events: {
      beginConnectAttempt: () => undefined,
      setConnected: (connected: boolean) => {
        if (connected) counts.connected += 1;
      },
    },
    organizations: { memberships: { refresh: async () => [{}] } },
    deviceFirst: {
      open: () => {
        if (!counts.loggedIn) counts.deviceFirstOpenedBeforeLogin = true;
        return {
          containerStore: treeStore,
          view: {
            updateRuntime: () => undefined,
            getSnapshot: () => ({
              documentSummariesByContainerId:
                script.summariesByContainer ?? new Map(),
            }),
          },
        };
      },
    },
    containerContents: {
      workflowRuntime: () => ({}),
      openTree: () => treeStore,
      documentQueries: () => ({ listPendingDownloads: async () => [] }),
    },
    dispose: () => {
      counts.disposed += 1;
    },
  } as unknown as Tearleads;
  const services: ColdPullServices = {
    openLocalDatabase: async () => ({
      client: { exec: async () => ({ rows: [] }) },
      measurements: { calls: 42, durationMs: 3.6 },
      captureSqlWindow: () => ({
        finish: () => {
          counts.sqlFinished += 1;
          return attribution;
        },
      }),
      close: () => {
        counts.closed += 1;
      },
    }),
    openDevice: () => ({
      sdk,
      timeline,
      loggedErrors: () => script.logged ?? [],
    }),
    waitForIdle: async () => {
      const steps = script.idle ?? [() => true];
      const step = steps[Math.min(counts.idleWaits, steps.length - 1)];
      counts.idleWaits += 1;
      return step ? step(timeline) : true;
    },
  };
  return { counts, attribution, services };
}

const pullInput = {
  origin: "http://proxy.test",
  trustOrigin: "http://api.test",
  keyPackage: {} as unknown as ExportedKeyPackage,
  expectedFolders: 3,
};

test("a pull reports the device's tree, requests and local statements, then cleans up", async () => {
  const { counts, attribution, services } = fakeDevice();
  const outcome = await coldPull(pullInput, services);
  expect(outcome.folders).toBe(3);
  expect(outcome.documents).toBe(0);
  expect(outcome.requests).toBe(2);
  expect(outcome.byRoute.map(({ route, count }) => ({ route, count }))).toEqual(
    [
      { route: PROJECTION, count: 1 },
      { route: VERIFY, count: 1 },
    ],
  );
  expect(outcome.localSql).toEqual({
    calls: 42,
    durationMs: 4,
    attribution,
  });
  expect(counts).toEqual({
    closed: 1,
    connected: 0,
    deviceFirstOpenedBeforeLogin: false,
    disposed: 1,
    idleWaits: 1,
    loggedIn: true,
    sqlFinished: 1,
  });
});

test("a device-first pull opens before login, deduplicates notes across folders, and ignores contacts", async () => {
  const summaries = new Map([
    [
      "folder-a",
      [
        { documentId: "note-1", documentKind: "note" },
        { documentId: "note-2", documentKind: "note" },
        { documentId: "self-contact", documentKind: "contact" },
      ],
    ],
    [
      "folder-b",
      [
        // Multi-linked note counted once; local-only null id ignored.
        { documentId: "note-1", documentKind: "note" },
        { documentId: "note-3", documentKind: "note" },
        { documentId: null, documentKind: "note" },
      ],
    ],
  ]);
  const { counts, services } = fakeDevice({ summariesByContainer: summaries });
  const outcome = await coldPull(
    { ...pullInput, expectedDocuments: 3 },
    services,
  );
  expect(outcome.folders).toBe(3);
  expect(outcome.documents).toBe(3);
  expect(counts.deviceFirstOpenedBeforeLogin).toBe(true);
  expect(counts.connected).toBe(1);
});

test("a pull waits for a request still in flight when the lanes go idle", async () => {
  let finishLate: ((outcome: "succeeded") => void) | undefined;
  const { counts, services } = fakeDevice({
    onRefresh: (timeline) => {
      finishLate = timeline.begin(SYNC);
      // It lands after the lanes first report idle.
      setTimeout(() => finishLate?.("succeeded"), 30);
    },
  });
  const outcome = await coldPull(pullInput, services);
  // The late request is counted, and idle is confirmed again after it.
  expect(outcome.byRoute).toContainEqual(
    expect.objectContaining({ route: SYNC, count: 1 }),
  );
  expect(outcome.requests).toBe(3);
  expect(counts.idleWaits).toBe(2);
});

test("a pull that cannot be trusted is refused and still cleans up", async () => {
  const refused = [
    {
      device: fakeDevice({ login: false }),
      message: "The new device could not sign in.",
    },
    {
      device: fakeDevice({
        onRefresh: (timeline) => timeline.begin(SYNC)("failed"),
      }),
      message: "1 requests of the pull failed.",
    },
    {
      device: fakeDevice({ idle: [() => false] }),
      message: "The new device's folder pull did not go idle.",
    },
    {
      device: fakeDevice({ nodes: 2 }),
      message: "The new device holds 2 folders, not 3.",
    },
    {
      device: fakeDevice({ logged: ["sync refused", "retry gave up"] }),
      message: "The pull logged 2 errors: sync refused",
    },
  ];
  for (const { device, message } of refused) {
    await expect(coldPull(pullInput, device.services)).rejects.toThrow(message);
    expect(device.counts).toMatchObject({
      closed: 1,
      disposed: 1,
      sqlFinished: 1,
    });
  }
});

test("a pull's time limit grows with its folders, documents, and latency", () => {
  const local = pullTimeoutMs(200, 0);
  expect(local).toBe(30 * 60_000);
  // Every request the pull could send, held for the latency in series.
  expect(pullTimeoutMs(200, 5_000) - local).toBe(200 * 4 * 5_000);
  expect(pullTimeoutMs(10_000, 300) - local).toBe(10_000 * 4 * 300);
  expect(pullTimeoutMs(54, 300, 100) - local).toBe(154 * 4 * 300);
});
