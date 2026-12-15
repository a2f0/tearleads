import { afterEach, expect, test } from "bun:test";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { waitFor } from "@testing-library/react";
import invariant from "invariant";
import { useEffect } from "react";
import {
  generatePaneKeyPairFromMenu,
  getExplorerSidebarItem,
  getExplorerSidebarItemsByName,
  getPaneRoot,
  getPaneUserId,
  readPaneRecoveryKey,
  renderDualPane,
  restorePaneFromRecoveryKey,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  createChildContainer,
  openExplorer,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import { requestPath } from "../../../../test/helpers/dualPaneRequestSummary";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  expectLifecycleNotes,
  expectLifecycleReads,
  expectNoLateLifecycleRequests,
  isLifecycleConnected,
  listLifecyclePendingWritesCount,
  observeReconnectSweep,
  renderLifecyclePane,
  seedLifecycleTree,
  setLifecycleNetworkMode,
  trackEngineLifecycle,
  unmountLifecyclePane,
  waitForLifecycleConnection,
  waitForLifecycleDisconnect,
  waitForLifecycleQuiet,
  waitForLifecycleTreeCrawl,
} from "../../../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  waitForPaneRuntimeToSettle,
} from "../../../../test/helpers/paneTestUtils";
import { measureWorkflowRequests } from "../../../../test/helpers/workflowRequestBudget";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { type PaneSide, usePaneSide } from "../dual-pane";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

test("a settled pane reconnects with no pending local work", async () => {
  useTestApiAppHandlers();
  const fixture = renderLifecyclePane();
  await seedLifecycleTree(fixture.pane);
  const sdk = fixture.sdk();
  const engineClient = fixture.engineClient();
  await waitForLifecycleConnection(sdk, 1, engineClient);
  expect(await listLifecyclePendingWritesCount(sdk, engineClient)).toBe(0);
  using sweep = observeReconnectSweep(sdk, engineClient);
  await measureWorkflowRequests({
    label: "disconnect without pending work",
    budget: { total: 0, byRequest: {} },
    mutations: [],
    operation: async () => {
      await setLifecycleNetworkMode(fixture.pane, true);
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
        "POST /containers/documents/query": 1,
        "GET /principals/organization/:organizationId/policy": 0,
        "GET /principals/group/:groupId/policy": 0,
        "GET /principals/history": 0,
        "POST /containers/writer-projections/query": 0,
        // Each listed head is one this device's creates authored and cached.
        "POST /documents/writer-projections/query": 0,
        // Unchanged documents (including self contact after #3515 retired
        // pullSystemDocument) skip empty syncs on reconnect.
        "POST /documents/:documentId/sync": 0,
      },
    },
    mutations: [],
    operation: async () => {
      await setLifecycleNetworkMode(fixture.pane, false);
      await waitForLifecycleConnection(sdk, 2, engineClient);
      await sweep.wait();
      await waitForLifecycleTreeCrawl(sdk, engineClient);
      expect(await listLifecyclePendingWritesCount(sdk, engineClient)).toBe(0);
    },
  });
  expectLifecycleReads(requests);
  await expectNoLateLifecycleRequests();
  await expectLifecycleNotes(fixture.pane);
  await unmountLifecyclePane(fixture);
}, 60_000);

function PeerSdkProbe({
  engineClients,
  sdks,
}: {
  engineClients: Map<PaneSide, EngineClient | null>;
  sdks: Map<PaneSide, Tearleads>;
}) {
  const sdk = useTearleads();
  const engineClient = useIdentityEngineClient();
  const side = usePaneSide();
  useEffect(() => {
    sdks.set(side, sdk);
  }, [sdks, side, sdk]);
  useEffect(() => {
    trackEngineLifecycle(engineClient);
    engineClients.set(side, engineClient);
  }, [engineClient, engineClients, side]);
  return null;
}

test("reconnect discovers one folder created by a peer while disconnected", async () => {
  useTestApiAppHandlers();
  const sdks = new Map<PaneSide, Tearleads>();
  const engineClients = new Map<PaneSide, EngineClient | null>();
  const view = renderDualPane({
    autoProvisionRight: false,
    children: <PeerSdkProbe engineClients={engineClients} sdks={sdks} />,
  });
  const observer = getPaneRoot(view, "left");
  const peer = getPaneRoot(view, "right");
  await seedLifecycleTree(observer);
  // A second session of the same identity has its own database and no sharing
  // mutations. Its one folder create is outside the reconnect measurement.
  await generatePaneKeyPairFromMenu(peer);
  await restorePaneFromRecoveryKey(peer, await readPaneRecoveryKey(observer));
  await openExplorer(peer);
  await expectLifecycleNotes(peer);
  expect(getPaneUserId(peer)).toBe(getPaneUserId(observer));
  const observerSdk = sdks.get("left");
  const peerSdk = sdks.get("right");
  invariant(observerSdk && peerSdk, "Expected both pane SDKs");
  const observerEngine = engineClients.get("left") ?? null;
  const peerEngine = engineClients.get("right") ?? null;
  expect(observerSdk.session.authToken).not.toBe(peerSdk.session.authToken);
  await waitForLifecycleConnection(observerSdk, 1, observerEngine);
  await waitForLifecycleConnection(peerSdk, 1, peerEngine);
  // Let peer's recovery-key restore and bootstrap writes settle and propagate
  // to observer before disconnecting observer, matching PaneRefreshRequestVolume.
  await waitForLifecycleQuiet();
  expect(
    await listLifecyclePendingWritesCount(observerSdk, observerEngine),
  ).toBe(0);
  expect(await listLifecyclePendingWritesCount(peerSdk, peerEngine)).toBe(0);
  using sweep = observeReconnectSweep(observerSdk, observerEngine);
  await setLifecycleNetworkMode(observer, true);
  await waitForLifecycleDisconnect(observerSdk, observerEngine);
  const createStart = listProxiedApiRequests().length;
  await createChildContainer(peer, "Created during disconnect");
  await waitFor(() => {
    expect(
      listProxiedApiRequests()
        .slice(createStart)
        .filter(
          (request) =>
            request.method === "POST" &&
            request.status === 200 &&
            requestPath(request.url) === "/containers/with-metadata-document",
        ),
    ).toHaveLength(1);
  });
  await waitForPaneRuntimeToSettle();
  await expectNoLateLifecycleRequests();
  expect(
    getExplorerSidebarItemsByName(observer, "Created during disconnect"),
  ).toHaveLength(0);

  const requests = await measureWorkflowRequests({
    label: "reconnect after peer folder create",
    budget: {
      // Measured 6 in every run, with no headroom: the new folder's container
      // + metadata document projections resolve in one batched query and one
      // catch-up batch lists the moved document lanes.
      total: 6,
      byRequest: {
        "POST /auth/ws-ticket": 1,
        // A peer's folder leaves the membership list unchanged.
        "GET /organization-memberships": 0,
        "GET /organizations/:organizationId/billing": 0,
        // The crawl, then the child lane of the folder it discovered.
        "POST /containers/parent-lanes/query": 2,
        "POST /containers/documents/query": 1,
        "GET /principals/organization/:organizationId/policy": 0,
        "GET /principals/group/:groupId/policy": 0,
        "GET /principals/history": 0,
        // The folder the peer created + its metadata document in one query.
        "POST /containers/writer-projections/query": 1,
        "POST /documents/writer-projections/query": 0,
        // Only the new folder's metadata document syncs.
        "POST /documents/:documentId/sync": 1,
      },
    },
    mutations: [],
    operation: async () => {
      await setLifecycleNetworkMode(observer, false);
      await waitForLifecycleConnection(observerSdk, 2, observerEngine);
      await sweep.wait();
      await waitForLifecycleTreeCrawl(observerSdk, observerEngine);
      expect(
        await listLifecyclePendingWritesCount(observerSdk, observerEngine),
      ).toBe(0);
      await waitFor(() =>
        expect(
          getExplorerSidebarItem(observer, "Created during disconnect"),
        ).toBeTruthy(),
      );
    },
  });
  expectLifecycleReads(requests);
  await expectNoLateLifecycleRequests();
  // Count the whole window, but prove it contains only the observer's traffic.
  expect(
    requests.every(
      (request) =>
        request.authorization === `Bearer ${observerSdk.session.authToken}`,
    ),
  ).toBe(true);
  await unmountLifecyclePane({
    engineClient: () => observerEngine,
    pane: observer,
    sdk: () => observerSdk,
    view,
  });
  expect(await isLifecycleConnected(peerSdk, peerEngine)).toBe(false);
  await expectNoLateLifecycleRequests();
}, 60_000);
