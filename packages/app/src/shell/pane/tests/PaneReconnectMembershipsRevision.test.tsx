import { afterEach, expect, spyOn, test } from "bun:test";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { waitFor } from "@testing-library/react";
import invariant from "invariant";
import { getExplorerSidebarItem } from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  expectOnlyLocalReads,
  storePeerFolder,
} from "../../../../test/helpers/explorer/openExplorerReads";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { ensureTestApiApp } from "../../../../test/helpers/msw/testApiApp";
import { requestPath } from "../../../../test/helpers/pane/dualPaneRequestSummary";
import {
  expectLifecycleNotes,
  expectLifecycleReads,
  expectNoLateLifecycleRequests,
  listLifecyclePendingWritesCount,
  observeReconnectSweep,
  renderLifecyclePane,
  seedLifecycleTree,
  setLifecycleNetworkMode,
  unmountLifecyclePane,
  waitForLifecycleConnection,
  waitForLifecycleDisconnect,
  waitForLifecycleTreeCrawl,
} from "../../../../test/helpers/pane/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  waitForPaneRuntimeToSettle,
} from "../../../../test/helpers/pane/paneTestUtils";
import { measureWorkflowRequests } from "../../../../test/helpers/workflowRequestBudget";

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

/**
 * Everything a settled pane sends to disconnect and reconnect when nothing
 * changed. The engine's share is pinned on the simulator; this also counts
 * what the app's own views and billing would add.
 */
async function measureUnchangedReconnect(
  pane: HTMLElement,
  sdk: Tearleads,
  engineClient: EngineClient,
): Promise<void> {
  using sweep = observeReconnectSweep(sdk, engineClient);
  await measureWorkflowRequests({
    label: "disconnect without pending work",
    budget: { total: 0, byRequest: {} },
    mutations: [],
    operation: async () => {
      await setLifecycleNetworkMode(pane, true);
      await waitForLifecycleDisconnect(sdk, engineClient);
    },
  });
  const requests = await measureWorkflowRequests({
    label: "reconnect without pending work",
    budget: {
      // Measured 3 in every run, with and without CPU load: no ordering adds
      // a request, so there is no headroom.
      total: 3,
      byRequest: {
        "POST /auth/ws-ticket": 1,
        // The acknowledgement names the revision of the list this pane
        // holds, so the unchanged list is applied without a read.
        "GET /organization-memberships": 0,
        "GET /organizations/:organizationId/billing": 0,
        // One crawl per connect, one request per crawl: the crawl that going
        // online starts gives way to the acknowledgement's.
        "POST /containers/parent-lanes/query": 1,
        // Owed once for the folders this pane wrote to.
        "POST /containers/documents/query": 1,
        "GET /principals/organization/:organizationId/policy": 0,
        "GET /principals/group/:groupId/policy": 0,
        "GET /principals/history": 0,
        "POST /containers/writer-projections/query": 0,
        // Each listed head is one this device's creates authored and cached.
        "POST /documents/writer-projections/query": 0,
        // Unchanged documents, the self contact included, are not synced.
        "POST /documents/:documentId/sync": 0,
      },
    },
    mutations: [],
    operation: async () => {
      await setLifecycleNetworkMode(pane, false);
      await waitForLifecycleConnection(sdk, 2, engineClient);
      await sweep.wait();
      await waitForLifecycleTreeCrawl(sdk, engineClient);
      expect(await listLifecyclePendingWritesCount(sdk, engineClient)).toBe(0);
    },
  });
  expectLifecycleReads(requests);
  await expectNoLateLifecycleRequests();
}

/**
 * What an open, connected Explorer sends when sync stores a peer's folder:
 * nothing. The simulator budgets how the engine finds the folder.
 */
async function expectPeerFolderCostsNoRequest(
  pane: HTMLElement,
  engineClient: EngineClient,
  organizationId: string,
): Promise<void> {
  const { state } = await engineClient.refreshSlice("explorer");
  const parentId = state?.containers.find(
    ({ displayName }) => displayName === "Canary A",
  )?.parentId;
  invariant(parentId, "Expected Canary A under the root");
  const start = listProxiedApiRequests().length;
  using dispatch = spyOn(engineClient, "dispatch");
  const displayName = "Created by a peer";
  await storePeerFolder(engineClient, {
    displayName,
    organizationId,
    parentId,
  });
  await waitFor(() =>
    expect(getExplorerSidebarItem(pane, displayName)).toBeTruthy(),
  );
  await expectOnlyLocalReads(dispatch, ["upsertContainer"]);
  expect(
    listProxiedApiRequests()
      .slice(start)
      .map((request) => requestPath(request.url)),
  ).toEqual([]);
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

test("a settled pane reconnects with three requests, reads the membership list only when it changed, and nothing for a peer's folder", async () => {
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
  expect(await listLifecyclePendingWritesCount(sdk, engineClient)).toBe(0);
  await measureUnchangedReconnect(fixture.pane, sdk, engineClient);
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

  await expectLifecycleNotes(fixture.pane);
  await expectPeerFolderCostsNoRequest(
    fixture.pane,
    engineClient,
    organizationId,
  );
  await unmountLifecyclePane(fixture);
  await expectNoLateLifecycleRequests();
}, 120_000);
