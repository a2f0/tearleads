import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createDomainScope,
  type DomainSyncSnapshot,
  type EngineClient,
  type SyncLaneSnapshot,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createMockEngineClient } from "../../../test/helpers/mockEngineClient";
import * as UseIdentityEngineClient from "../engine/useIdentityEngineClient";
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
