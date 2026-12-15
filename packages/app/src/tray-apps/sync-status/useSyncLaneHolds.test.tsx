import { afterEach, expect, spyOn, test } from "bun:test";
import { createDomainScope, type DomainScope } from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createMockEngineClient } from "../../../test/helpers/mockEngineClient";
import * as UseIdentityEngineClient from "../../providers/engine/useIdentityEngineClient";
import { useSyncLaneHolds } from "./useSyncLaneHolds";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  for (const spy of spies.splice(0)) spy.mockRestore();
});

const NO_PAUSES: ReadonlySet<string> = new Set();

function renderHolds(domainScope: DomainScope) {
  return renderHook(
    ({ online }: { online: boolean }) =>
      useSyncLaneHolds({
        activityDelays: { enterMs: 20, exitMs: 20 },
        dbReady: true,
        domainScope,
        online,
        pausedOrganizationIds: NO_PAUSES,
        writeOrganizationIds: [],
      }),
    { initialProps: { online: true } },
  );
}

test("a running lane shows as held activity and a failing one as a failure", async () => {
  const domainScope = createDomainScope();
  const mockEngine = createMockEngineClient({
    initialSyncStatus: {
      rootRefreshInProgress: true,
      treeReady: false,
    },
  });
  spies.push(
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      mockEngine.client,
    ),
  );
  const holds = renderHolds(domainScope);

  await waitFor(() => expect(holds.result.current.lanes.running).toBe(1));
  await waitFor(() => expect(holds.result.current.syncActive).toBe(true));

  await act(async () => {
    mockEngine.emitSyncStatus({
      primaryAttention: "Sync failed (500)",
      rootRefreshInProgress: false,
      treeReady: false,
    });
  });
  await waitFor(() =>
    expect(holds.result.current.lanes).toEqual({
      failed: 1,
      firstError: "Sync failed (500)",
      running: 1,
    }),
  );

  // Offline, the same lanes are neither activity nor failures.
  holds.rerender({ online: false });
  expect(holds.result.current.lanes).toEqual({
    failed: 0,
    firstError: null,
    running: 0,
  });

  await act(async () => {
    mockEngine.emitSyncStatus({
      primaryAttention: null,
      rootRefreshInProgress: false,
      treeReady: true,
    });
  });
  holds.rerender({ online: true });
  await waitFor(() => expect(holds.result.current.syncActive).toBe(false));
});

test("a publish that changes no count keeps the same lane summary", async () => {
  const domainScope = createDomainScope();
  const mockEngine = createMockEngineClient({
    initialSyncStatus: {
      rootRefreshInProgress: true,
      treeReady: false,
    },
  });
  spies.push(
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      mockEngine.client,
    ),
  );
  const holds = renderHolds(domainScope);
  await waitFor(() => expect(holds.result.current.lanes.running).toBe(1));
  const before = holds.result.current.lanes;

  // Repeated sync status emissions with unchanged counts preserve summary identity.
  await act(async () => {
    mockEngine.emitSyncStatus({
      rootRefreshInProgress: true,
      treeReady: false,
    });
    mockEngine.emitSyncStatus({
      rootRefreshInProgress: true,
      treeReady: false,
    });
    await Promise.resolve();
  });
  expect(holds.result.current.lanes).toBe(before);
});
