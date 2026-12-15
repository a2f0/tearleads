import { afterEach, expect, test } from "bun:test";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import invariant from "invariant";
import { requestPath } from "../../../../test/helpers/dualPaneRequestSummary";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { ensureTestApiApp } from "../../../../test/helpers/msw/testApiApp";
import {
  observeReconnectSweep,
  renderLifecyclePane,
  seedLifecycleTree,
  setLifecycleNetworkMode,
  unmountLifecyclePane,
  waitForLifecycleConnection,
  waitForLifecycleDisconnect,
  waitForLifecycleTreeCrawl,
} from "../../../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  waitForPaneRuntimeToSettle,
} from "../../../../test/helpers/paneTestUtils";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

function membershipReads(start: number): number {
  return listProxiedApiRequests()
    .slice(start)
    .filter(
      (request) =>
        request.method === "GET" &&
        requestPath(request.url) === "/organization-memberships",
    ).length;
}

async function readAppliedMembershipsState(engineClient: EngineClient) {
  const status = await engineClient.dispatch({ method: "syncStatus" });
  invariant(status.kind === "syncStatus", "Expected syncStatus response");
  return {
    memberships: status.status.organizationMemberships ?? [],
    revision: status.status.organizationMembershipsRevision ?? null,
  };
}

/** One disconnect and acknowledged reconnect; returns the list reads it made. */
async function reconnect(
  pane: HTMLElement,
  sdk: Tearleads,
  engineClient: EngineClient,
  generation: number,
  whileDisconnected: () => Promise<void> = async () => undefined,
): Promise<number> {
  using sweep = observeReconnectSweep(sdk, engineClient);
  await setLifecycleNetworkMode(pane, true);
  await waitForLifecycleDisconnect(sdk, engineClient);
  await whileDisconnected();
  const start = listProxiedApiRequests().length;
  await setLifecycleNetworkMode(pane, false);
  await waitForLifecycleConnection(sdk, generation, engineClient);
  await sweep.wait();
  await waitForLifecycleTreeCrawl(sdk, engineClient);
  await waitForPaneRuntimeToSettle();
  return membershipReads(start);
}

// The session user's choice made on another device: the same account, through
// the API directly. Its hint is published to a hub that holds no socket of
// this pane, so the pane never receives it.
async function pauseOnAnotherDevice(
  sdk: Tearleads,
  organizationId: string,
  syncPaused: boolean,
): Promise<void> {
  const api = await ensureTestApiApp();
  const response = await api.fetch(
    new Request(
      `http://localhost:3001/organization-memberships/${organizationId}`,
      {
        body: JSON.stringify({ syncPaused }),
        headers: {
          Authorization: `Bearer ${sdk.session.authToken}`,
          "Content-Type": "application/json",
        },
        method: "PUT",
      },
    ),
  );
  expect(response.status).toBe(200);
}

test("a reconnect reads the membership list only when it changed while disconnected", async () => {
  useTestApiAppHandlers();
  const fixture = renderLifecyclePane();
  await seedLifecycleTree(fixture.pane);
  const sdk = fixture.sdk();
  const engineClient = fixture.engineClient();
  invariant(engineClient, "Expected Rust engine client");
  await waitForLifecycleConnection(sdk, 1, engineClient);
  await waitForLifecycleTreeCrawl(sdk, engineClient);
  const organizationId = sdk.runtime.input().auth.defaultOrganizationId;
  invariant(organizationId, "Expected the personal organization");
  // The first connect held nothing, read the list, and holds it now.
  const initialState = await readAppliedMembershipsState(engineClient);
  const initial = initialState.revision;
  invariant(initial, "Expected the first connect to hold a revision");
  expect(initialState.memberships[0]).toMatchObject({
    organizationId,
    syncPaused: false,
  });

  // Unchanged: the acknowledgement names the held list, so no HTTP read runs.
  expect(await reconnect(fixture.pane, sdk, engineClient, 2)).toBe(0);
  const unchangedState = await readAppliedMembershipsState(engineClient);
  expect(unchangedState.revision).toBe(initial);
  expect(unchangedState.memberships[0]?.syncPaused).toBe(false);

  // Changed while disconnected, hint lost: the acknowledgement's revision is
  // not the held one, so the reconnect reads and applies the new list.
  expect(
    await reconnect(fixture.pane, sdk, engineClient, 3, () =>
      pauseOnAnotherDevice(sdk, organizationId, true),
    ),
  ).toBe(1);
  const pausedState = await readAppliedMembershipsState(engineClient);
  const paused = pausedState.revision;
  expect(paused).not.toBe(initial);
  expect(pausedState.memberships[0]).toMatchObject({
    organizationId,
    syncPaused: true,
  });

  // The list it read is the one it holds: unchanged again, no read.
  expect(await reconnect(fixture.pane, sdk, engineClient, 4)).toBe(0);
  expect((await readAppliedMembershipsState(engineClient)).revision).toBe(
    paused,
  );

  // Back to the first list's rows is back to its revision, which this scope
  // no longer holds: it reads rather than keep the paused list.
  expect(
    await reconnect(fixture.pane, sdk, engineClient, 5, () =>
      pauseOnAnotherDevice(sdk, organizationId, false),
    ),
  ).toBe(1);
  const resumedState = await readAppliedMembershipsState(engineClient);
  expect(resumedState.revision).toBe(initial);
  expect(resumedState.memberships[0]).toMatchObject({
    organizationId,
    syncPaused: false,
  });

  await unmountLifecyclePane(fixture);
}, 120_000);
