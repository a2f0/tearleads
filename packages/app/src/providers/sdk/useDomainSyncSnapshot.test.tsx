import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createDomainScope,
  type DomainSyncSnapshot,
  type EngineClient,
  type SyncLaneSnapshot,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  createMockEngineClient,
  createReadyEngineSyncStatus,
} from "../../../test/helpers/engine/mockEngineClient";
import * as UseIdentityEngineClient from "../engine/useIdentityEngineClient";
import {
  isEngineStructuralSyncActive,
  projectEngineSyncSnapshot,
} from "./engineSyncSnapshotProjection";
import {
  hasActiveStructuralSync,
  useDomainStructuralSyncActive,
  useDomainSyncSnapshot,
} from "./useDomainSyncSnapshot";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  for (const spy of spies.splice(0)) spy.mockRestore();
});

test("a mounted sync panel observes a replacement engine client's lanes", async () => {
  const scope = createDomainScope();
  const engineA = createMockEngineClient({
    initialSyncStatus: { treeReady: true },
  });
  const engineB = createMockEngineClient({
    initialSyncStatus: {
      pendingDocumentSyncs: [{ documentId: "doc-1", localId: "replacement" }],
      treeReady: true,
    },
  });
  let activeClient: EngineClient = engineA.client;
  spies.push(
    spyOn(
      UseIdentityEngineClient,
      "useIdentityEngineClient",
    ).mockImplementation(() => activeClient),
  );

  const panel = renderHook(() => useDomainSyncSnapshot(scope));
  await waitFor(() =>
    expect(
      panel.result.current.lanes.some(
        (lane) => lane.key === "engine:containers",
      ),
    ).toBe(true),
  );

  activeClient = engineB.client;
  panel.rerender();
  await waitFor(() =>
    expect(
      panel.result.current.lanes.some(
        (lane) => lane.key === "documents:replacement",
      ),
    ).toBe(true),
  );
});

function lane(overrides: Partial<SyncLaneSnapshot>): SyncLaneSnapshot {
  return {
    blobStorageKey: null,
    errorCount: 0,
    key: "container-contents",
    label: "Folders",
    lastAction: "requested",
    lastActionAt: "2026-11-24T00:00:00.000Z",
    lastCompletedAt: null,
    lastError: null,
    lastFailedAt: null,
    lastRequestedAt: "2026-11-24T00:00:00.000Z",
    lastStartedAt: null,
    phase: "structural",
    progress: null,
    registrationIndex: 0,
    requestCount: 1,
    requested: true,
    runAbandoned: false,
    runCount: 0,
    runDurations: null,
    running: false,
    status: "queued",
    ...overrides,
  };
}

function lanes(...entries: SyncLaneSnapshot[]): DomainSyncSnapshot {
  return {
    hasPendingWork: true,
    lanes: entries,
    pumpActive: true,
    updatedAt: "2026-11-24T00:00:00.000Z",
  };
}

const NOTE = {
  key: "documents:note",
  label: "Note",
  phase: "document",
} as const;

test("structural sync is working while a structural lane is requested or running", () => {
  expect(hasActiveStructuralSync(lanes(lane({})))).toBe(true);
  expect(
    hasActiveStructuralSync(lanes(lane({ requested: false, running: true }))),
  ).toBe(true);
  expect(hasActiveStructuralSync(lanes(lane({ requested: false })))).toBe(
    false,
  );
  expect(hasActiveStructuralSync(lanes())).toBe(false);
  // Document lanes bring content, not containers.
  expect(hasActiveStructuralSync(lanes(lane({ ...NOTE, running: true })))).toBe(
    false,
  );
});

test("a failing structural lane does not count, nor the lanes queued behind it", () => {
  const backingOff = lane({ lastError: "Network error", status: "queued" });
  expect(hasActiveStructuralSync(lanes(backingOff, lane(NOTE)))).toBe(false);
  expect(
    hasActiveStructuralSync(
      lanes(lane({ lastError: "Network error", running: true })),
    ),
  ).toBe(false);
});

test("structural sync activity follows the engine's status and settles while a failing lane retries", async () => {
  const scope = createDomainScope();
  const mockEngine = createMockEngineClient({
    initialSyncStatus: {
      authenticated: true,
      credentialsInstalled: true,
      primaryAttention: null,
      rootRefreshInProgress: false,
      treeReady: true,
    },
  });
  spies.push(
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      mockEngine.client,
    ),
  );
  const view = renderHook(() => useDomainStructuralSyncActive(scope));
  await waitFor(() => expect(view.result.current).toBe(false));

  // Failing structural sync settles as inactive while retrying.
  await act(async () => {
    mockEngine.emitSyncStatus({
      primaryAttention: "Network error",
      rootRefreshInProgress: true,
      treeReady: false,
    });
  });
  expect(view.result.current).toBe(false);

  // Healthy structural sync activates and then settles when treeReady becomes true.
  await act(async () => {
    mockEngine.emitSyncStatus({
      primaryAttention: null,
      rootRefreshInProgress: true,
      treeReady: false,
    });
  });
  expect(view.result.current).toBe(true);

  await act(async () => {
    mockEngine.emitSyncStatus({
      primaryAttention: null,
      rootRefreshInProgress: false,
      treeReady: true,
    });
  });
  expect(view.result.current).toBe(false);
});

test("an unreachable server shows as sync still working, without an error or a busy tree", async () => {
  const scope = createDomainScope();
  const lastLaneErrors = {
    "struct:parent:root": "network request failed: Failed to fetch",
  };
  const mockEngine = createMockEngineClient({
    initialSyncStatus: {
      lastLaneErrors,
      rootRefreshInProgress: true,
      treeReady: false,
    },
  });
  spies.push(
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      mockEngine.client,
    ),
  );
  const view = renderHook(() => ({
    snapshot: useDomainSyncSnapshot(scope),
    structuralActive: useDomainStructuralSyncActive(scope),
  }));
  const structuralLane = () => view.result.current.snapshot.lanes[0];
  await waitFor(() => expect(structuralLane()?.running).toBe(true));
  expect(structuralLane()?.lastError).toBeNull();
  // The folder list must not spin for as long as the outage lasts.
  await waitFor(() => expect(view.result.current.structuralActive).toBe(false));

  // A backed-off lane has no request in flight, yet sync is not finished.
  await act(async () => {
    mockEngine.emitSyncStatus({ lastLaneErrors, treeReady: true });
  });
  expect(structuralLane()?.status).toBe("running");

  await act(async () => {
    mockEngine.emitSyncStatus({ lastLaneErrors: {}, treeReady: true });
  });
  expect(structuralLane()?.status).toBe("complete");

  // Silent session renewal before treeReady keeps structural sync active so
  // Explorer stays on "Syncing folders", whereas host sign-in required settles it.
  await act(async () => {
    mockEngine.emitSyncStatus({
      lastLaneErrors: {},
      sessionStanding: "renewing",
      treeReady: false,
    });
  });
  expect(view.result.current.structuralActive).toBe(true);

  await act(async () => {
    mockEngine.emitSyncStatus({
      lastLaneErrors: {},
      sessionStanding: "sign_in_required",
      treeReady: false,
    });
  });
  expect(view.result.current.structuralActive).toBe(false);
});

test("structural runCount increments only on completion and timestamps update on new runs", () => {
  // Initial hydration into an already-complete state preserves earlier rootListingConfirmedAt.
  const hydrated = projectEngineSyncSnapshot(
    createReadyEngineSyncStatus({
      rootListingConfirmedAt: "2026-12-18T11:55:00.000Z",
    }),
    projectEngineSyncSnapshot(null, null, "2026-12-18T12:00:00.000Z"),
    "2026-12-18T12:00:00.500Z",
  );
  expect(hydrated.lanes[0]?.lastCompletedAt).toBe("2026-12-18T11:55:00.000Z");

  const s1 = projectEngineSyncSnapshot(
    createReadyEngineSyncStatus({ rootRefreshInProgress: true }),
    null,
    "2026-12-18T12:00:01.000Z",
  );
  // Second running tick while treeReady is true must NOT bump runCount.
  const s2 = projectEngineSyncSnapshot(
    createReadyEngineSyncStatus({ rootRefreshInProgress: true }),
    s1,
    "2026-12-18T12:00:02.000Z",
  );
  expect(s2.lanes[0]?.status).toBe("running");
  expect(s2.lanes[0]?.runCount).toBe(0);
  expect(s2.lanes[0]?.lastStartedAt).toBe("2026-12-18T12:00:01.000Z");

  const s3 = projectEngineSyncSnapshot(
    createReadyEngineSyncStatus({ rootRefreshInProgress: false }),
    s2,
    "2026-12-18T12:00:03.000Z",
  );
  expect(s3.lanes[0]?.status).toBe("complete");
  expect(s3.lanes[0]?.runCount).toBe(1);
  expect(s3.lanes[0]?.lastCompletedAt).toBe("2026-12-18T12:00:03.000Z");

  // Starting a later run advances lastStartedAt and lastRequestedAt.
  const s4 = projectEngineSyncSnapshot(
    createReadyEngineSyncStatus({ rootRefreshInProgress: true }),
    s3,
    "2026-12-18T12:05:00.000Z",
  );
  expect(s4.lanes[0]?.status).toBe("running");
  expect(s4.lanes[0]?.runCount).toBe(1);
  expect(s4.lanes[0]?.lastStartedAt).toBe("2026-12-18T12:05:00.000Z");
  expect(s4.lanes[0]?.lastRequestedAt).toBe("2026-12-18T12:05:00.000Z");

  // Completing the second run bumps runCount once and updates lastCompletedAt.
  const s5 = projectEngineSyncSnapshot(
    createReadyEngineSyncStatus({ rootRefreshInProgress: false }),
    s4,
    "2026-12-18T12:05:02.000Z",
  );
  expect(s5.lanes[0]?.runCount).toBe(2);
  expect(s5.lanes[0]?.lastCompletedAt).toBe("2026-12-18T12:05:02.000Z");

  // A subsequent non-root structural run still advances lastCompletedAt even
  // when rootListingConfirmedAt holds an earlier timestamp, and keeps it on
  // subsequent steady ticks.
  const confirmedAt = "2026-12-18T12:00:03.000Z";
  const s6 = projectEngineSyncSnapshot(
    createReadyEngineSyncStatus({
      discoveryHttpInFlight: true,
      rootListingConfirmedAt: confirmedAt,
    }),
    s5,
    "2026-12-18T12:06:00.000Z",
  );
  const s7 = projectEngineSyncSnapshot(
    createReadyEngineSyncStatus({
      discoveryHttpInFlight: false,
      rootListingConfirmedAt: confirmedAt,
    }),
    s6,
    "2026-12-18T12:06:05.000Z",
  );
  const s8 = projectEngineSyncSnapshot(
    createReadyEngineSyncStatus({
      discoveryHttpInFlight: false,
      rootListingConfirmedAt: confirmedAt,
    }),
    s7,
    "2026-12-18T12:06:10.000Z",
  );
  expect(s7.lanes[0]?.runCount).toBe(3);
  expect(s7.lanes[0]?.lastCompletedAt).toBe("2026-12-18T12:06:05.000Z");
  expect(s8.lanes[0]?.lastCompletedAt).toBe("2026-12-18T12:06:05.000Z");
});

test("in-flight document sync projects as running and foreground HTTP does not run structural", () => {
  const foregroundOnly = createReadyEngineSyncStatus({
    activeForegroundWorkflowIds: [7],
    activeHttpRequestIds: [7],
    pendingHttpRequestId: 7,
  });
  expect(isEngineStructuralSyncActive(foregroundOnly)).toBe(false);
  const fgSnap = projectEngineSyncSnapshot(
    foregroundOnly,
    null,
    "2026-12-18T12:10:00.000Z",
  );
  expect(fgSnap.lanes[0]?.status).toBe("complete");
  expect(fgSnap.lanes[0]?.running).toBe(false);
  expect(fgSnap.pumpActive).toBe(false);

  // Pre-credentials pending document stays queued.
  const preCreds = projectEngineSyncSnapshot(
    createReadyEngineSyncStatus({
      credentialsInstalled: false,
      pendingDocumentSyncs: [{ documentId: "srv-1", localId: "loc-1" }],
    }),
    fgSnap,
    "2026-12-18T12:10:01.000Z",
  );
  expect(preCreds.lanes[1]).toMatchObject({
    lastAction: "requested",
    requested: true,
    running: false,
    status: "queued",
  });

  // Active background document sync projects as running without tripping structural.
  const inFlightDoc = projectEngineSyncSnapshot(
    createReadyEngineSyncStatus({
      activeForegroundWorkflowIds: [],
      activeHttpRequestIds: [8],
      credentialsInstalled: true,
      pendingDocumentSyncs: [{ documentId: "srv-1", localId: "loc-1" }],
      pendingHttpRequestId: 8,
    }),
    preCreds,
    "2026-12-18T12:10:02.000Z",
  );
  expect(inFlightDoc.lanes[0]).toMatchObject({
    running: false,
    status: "complete",
  });
  expect(inFlightDoc.lanes[1]).toMatchObject({
    lastAction: "started",
    lastRequestedAt: "2026-12-18T12:10:01.000Z",
    lastStartedAt: "2026-12-18T12:10:02.000Z",
    requested: false,
    running: true,
    status: "running",
  });
  expect(inFlightDoc.pumpActive).toBe(true);
  expect(inFlightDoc.hasPendingWork).toBe(true);
});
