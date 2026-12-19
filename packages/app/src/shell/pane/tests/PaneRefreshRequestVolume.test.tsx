import { afterEach, expect, spyOn, test } from "bun:test";
import type {
  EngineClient,
  ReconciliationService,
  Tearleads,
} from "@tearleads/client-sdk";
import { listEngineAllDocuments } from "@tearleads/client-sdk/engine-workflows";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import { useEffect } from "react";
import {
  generatePaneKeyPairFromMenu,
  getExplorerWindowRoot,
  getPaneRoot,
  getPaneUserId,
  interact,
  readPaneRecoveryKey,
  renderDualPane,
  restorePaneFromRecoveryKey,
  selectContainerAndWaitForItemTable,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  clickExplorerRefresh,
  createNoteInContainer,
  openExplorer,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import { requestPath } from "../../../../test/helpers/dualPaneRequestSummary";
import { dropMswServerEventsWhere } from "../../../../test/helpers/msw/eventDropRules";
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
  seedLifecycleTree,
  trackEngineLifecycle,
  unmountLifecyclePane,
  waitForLifecycleConnection,
  waitForLifecycleQuiet,
} from "../../../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  renderPane,
  waitForPaneRuntimeToSettle,
} from "../../../../test/helpers/paneTestUtils";
import type { ProxiedApiRequestBudget } from "../../../../test/helpers/proxiedApiRequestBudget";
import { measureWorkflowRequests } from "../../../../test/helpers/workflowRequestBudget";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { useDeviceFirstContainerContents } from "../../../stores/device-first/DeviceFirstProvider";
import { type PaneSide, usePaneSide } from "../dual-pane";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const REBUILD_ACTION = "Rebuild Sync State";

/**
 * Observe, never invoke, the reconciler sweep Explorer's Refresh or Rebuild
 * starts, so a measurement ends after the sweep rather than at the click.
 */
function observeRefreshSweep(
  reconciler: ReconciliationService,
  method: "catchUpNow" | "reconcileNow",
) {
  const sweep = spyOn(reconciler, method);
  return {
    [Symbol.dispose]: () => sweep.mockRestore(),
    wait: async () => {
      await waitFor(() => expect(sweep).toHaveBeenCalledTimes(1));
      const result = sweep.mock.results[0];
      invariant(result?.type === "return", `Expected a ${method} promise`);
      await act(async () => {
        await result.value;
      });
      await waitForPaneRuntimeToSettle();
    },
  };
}

async function toggleExplorerFileMenu(pane: HTMLElement) {
  await interact(() => {
    fireEvent.click(
      within(getExplorerWindowRoot(pane)).getByRole("menuitem", {
        name: "File",
      }),
    );
  });
}

/** Explorer's toolbar Rebuild, which the windowed and routed shells draw. */
function queryRebuildAction(pane: HTMLElement) {
  return within(getExplorerWindowRoot(pane)).queryByRole("button", {
    name: REBUILD_ACTION,
  });
}

async function clickRebuildAction(pane: HTMLElement) {
  const action = await within(getExplorerWindowRoot(pane)).findByRole(
    "button",
    { name: REBUILD_ACTION },
  );
  invariant(action instanceof HTMLButtonElement, "Expected Rebuild.");
  await waitFor(() => expect(action.disabled).toBe(false));
  await interact(() => {
    fireEvent.click(action);
  });
}

async function clickExplorerFileMenuItem(pane: HTMLElement, name: string) {
  await toggleExplorerFileMenu(pane);
  const item = await within(getExplorerWindowRoot(pane)).findByRole(
    "menuitem",
    { name },
  );
  invariant(item instanceof HTMLButtonElement, `Expected "${name}".`);
  await waitFor(() => expect(item.disabled).toBe(false));
  await interact(() => {
    fireEvent.click(item);
  });
}

/** Routes a Refresh with nothing to recover never requests. */
const NO_READS = {
  "POST /containers/writer-projections/query": 0,
  "POST /documents/writer-projections/query": 0,
  "POST /documents/:documentId/sync": 0,
  "POST /documents/pulls/query": 0,
  "GET /principals/organization/:organizationId/policy": 0,
  "GET /principals/history": 0,
} as const;

/** Measures one Refresh, from the click until its catch-up settles. */
async function measureRefresh(
  pane: HTMLElement,
  reconciler: ReconciliationService,
  input: { label: string; budget: ProxiedApiRequestBudget },
) {
  using sweep = observeRefreshSweep(reconciler, "catchUpNow");
  const requests = await measureWorkflowRequests({
    ...input,
    mutations: [],
    operation: async () => {
      await clickExplorerRefresh(pane);
      await sweep.wait();
    },
  });
  expectLifecycleReads(requests);
  await expectNoLateLifecycleRequests();
}

function renderRefreshLifecyclePane() {
  let currentSdk: Tearleads | undefined;
  let currentEngine: EngineClient | null = null;
  let currentReconciler: ReconciliationService | undefined;

  function RefreshProbe() {
    const sdk = useTearleads();
    const engine = useIdentityEngineClient();
    const { reconciler } = useDeviceFirstContainerContents();
    useEffect(() => {
      currentSdk = sdk;
    }, [sdk]);
    useEffect(() => {
      trackEngineLifecycle(engine);
      currentEngine = engine;
    }, [engine]);
    useEffect(() => {
      currentReconciler = reconciler;
    }, [reconciler]);
    return null;
  }

  const view = renderPane({
    children: <RefreshProbe />,
    hostConfig: createTestHostConfig({ autoProvisionIdentity: true }),
  });
  const pane = view.container.querySelector<HTMLElement>(".pane");
  invariant(pane, "Expected lifecycle pane");
  return {
    engineClient: () => currentEngine,
    pane,
    reconciler: () => {
      invariant(currentReconciler, "Expected reconciler");
      return currentReconciler;
    },
    sdk: () => {
      invariant(currentSdk, "Expected mounted SDK");
      return currentSdk;
    },
    view,
  };
}

test("Refresh on a settled pane reads no document; Rebuild reads every one it lists", async () => {
  useTestApiAppHandlers();
  const fixture = renderRefreshLifecyclePane();
  await seedLifecycleTree(fixture.pane);
  const sdk = fixture.sdk();
  await waitForLifecycleConnection(sdk, 1, fixture.engineClient);
  await waitForLifecycleQuiet();
  // Rebuild is a repair offered only with the sync diagnostics.
  expect(queryRebuildAction(fixture.pane)).toBe(null);

  await measureRefresh(fixture.pane, fixture.reconciler(), {
    label: "first explorer refresh after local creates",
    budget: {
      total: 4,
      bodyBytes: { request: 4_500, response: 12_000 },
      byRequest: {
        "POST /containers/parent-lanes/query": 1,
        "POST /containers/documents/query": 3,
        ...NO_READS,
      },
    },
  });
  await measureRefresh(fixture.pane, fixture.reconciler(), {
    label: "explorer refresh with nothing changed",
    budget: {
      total: 4,
      bodyBytes: { request: 4_500, response: 12_000 },
      byRequest: {
        "POST /containers/parent-lanes/query": 1,
        "POST /containers/documents/query": 3,
        ...NO_READS,
      },
    },
  });

  await clickExplorerFileMenuItem(fixture.pane, "Sync Lanes");
  {
    using sweep = observeRefreshSweep(fixture.reconciler(), "reconcileNow");
    const requests = await measureWorkflowRequests({
      label: "explorer rebuild with nothing changed",
      budget: {
        total: 4,
        bodyBytes: { request: 6_500, response: 14_000 },
        byRequest: {
          "POST /containers/parent-lanes/query": 1,
          "POST /containers/documents/query": 2,
          "POST /containers/writer-projections/query": 0,
          "POST /documents/writer-projections/query": 0,
          "POST /documents/pulls/query": 1,
          "POST /documents/:documentId/sync": 0,
          "GET /principals/organization/:organizationId/policy": 0,
          "GET /principals/history": 0,
        },
      },
      mutations: [],
      operation: async () => {
        await clickRebuildAction(fixture.pane);
        await sweep.wait();
        await waitForLifecycleQuiet();
      },
    });
    expectLifecycleReads(requests);
    // Refresh read no document. Rebuild reads all, though none changed.
    const engine = fixture.engineClient();
    invariant(engine, "Expected Rust engine client");
    const held = await listEngineAllDocuments(engine);
    expect(held.map(({ title }) => title)).toEqual(
      expect.arrayContaining(["Note in Canary A", "Note in Canary B"]),
    );
    const pull = requests.find((request) =>
      request.url.endsWith("/documents/pulls/query"),
    );
    const { items } = JSON.parse(pull?.requestBody ?? "{}");
    expect(
      new Set(items?.map((item: { documentId: string }) => item.documentId)),
    ).toEqual(new Set(held.map(({ documentId }) => documentId)));
  }
  await expectNoLateLifecycleRequests();
  await expectLifecycleNotes(fixture.pane);
  await unmountLifecyclePane(fixture);
}, 90_000);

function PeerSdkProbe({
  engineClients,
  reconcilers,
  sdks,
}: {
  engineClients: Map<PaneSide, EngineClient | null>;
  reconcilers: Map<PaneSide, ReconciliationService>;
  sdks: Map<PaneSide, Tearleads>;
}) {
  const sdk = useTearleads();
  const engine = useIdentityEngineClient();
  const { reconciler } = useDeviceFirstContainerContents();
  const side = usePaneSide();
  useEffect(() => {
    sdks.set(side, sdk);
  }, [sdks, side, sdk]);
  useEffect(() => {
    trackEngineLifecycle(engine);
    engineClients.set(side, engine);
  }, [engineClients, side, engine]);
  useEffect(() => {
    reconcilers.set(side, reconciler);
  }, [reconcilers, side, reconciler]);
  return null;
}

const PEER_NOTE = "Peer note with a lost hint";

test("Refresh recovers a peer's note whose hints were lost on a connected socket", async () => {
  useTestApiAppHandlers();
  const sdks = new Map<PaneSide, Tearleads>();
  const engineClients = new Map<PaneSide, EngineClient | null>();
  const reconcilers = new Map<PaneSide, ReconciliationService>();
  const view = renderDualPane({
    autoProvisionRight: false,
    children: (
      <PeerSdkProbe
        engineClients={engineClients}
        reconcilers={reconcilers}
        sdks={sdks}
      />
    ),
  });
  const observer = getPaneRoot(view, "left");
  const peer = getPaneRoot(view, "right");
  await seedLifecycleTree(observer);
  // A second session of the same identity, with its own database.
  await generatePaneKeyPairFromMenu(peer);
  await restorePaneFromRecoveryKey(peer, await readPaneRecoveryKey(observer));
  await openExplorer(peer);
  await expectLifecycleNotes(peer);
  expect(getPaneUserId(peer)).toBe(getPaneUserId(observer));
  const observerSdk = sdks.get("left");
  const peerSdk = sdks.get("right");
  invariant(observerSdk && peerSdk, "Expected both pane SDKs");
  await waitForLifecycleConnection(
    observerSdk,
    1,
    () => engineClients.get("left") ?? null,
  );
  await waitForLifecycleConnection(
    peerSdk,
    1,
    () => engineClients.get("right") ?? null,
  );
  await waitForLifecycleQuiet();

  // The broker loses every hint while both sockets stay connected.
  using lostHints = dropMswServerEventsWhere(() => true);
  const createStart = listProxiedApiRequests().length;
  await createNoteInContainer(peer, "Canary A", PEER_NOTE);
  await waitForLifecycleQuiet();
  lostHints.stop();
  expect(lostHints.dropped()).toBeGreaterThan(0);
  expect(
    listProxiedApiRequests()
      .slice(createStart)
      .some(
        (request) =>
          request.authorization === `Bearer ${peerSdk.session.authToken}` &&
          request.method === "POST" &&
          request.status === 200 &&
          (requestPath(request.url) === "/documents" ||
            /^\/documents\/[^/]+\/sync$/u.test(requestPath(request.url))),
      ),
  ).toBe(true);
  const observerEngine = engineClients.get("left") ?? null;
  expect(await isLifecycleConnected(observerSdk, observerEngine)).toBe(true);
  const observerFolder = await selectContainerAndWaitForItemTable(
    observer,
    "Canary A",
  );
  expect(
    within(observerFolder).queryByRole("button", { name: PEER_NOTE }),
  ).toBe(null);
  await waitForLifecycleQuiet();

  const observerReconciler = reconcilers.get("left");
  invariant(observerReconciler, "Expected observer reconciler");
  using sweep = observeRefreshSweep(observerReconciler, "catchUpNow");
  const requests = await measureWorkflowRequests({
    label: "explorer refresh after a peer note whose hints were lost",
    budget: {
      total: 6,
      bodyBytes: { request: 6_500, response: 85_000 },
      byRequest: {
        "GET /auth/device-states/:userId": 1,
        "POST /containers/parent-lanes/query": 1,
        "POST /containers/documents/query": 3,
        "POST /documents/writer-projections/query": 1,
        "POST /documents/:documentId/sync": 1,
        "POST /containers/writer-projections/query": 0,
        "GET /principals/organization/:organizationId/policy": 0,
        "GET /principals/history": 0,
      },
    },
    mutations: [],
    operation: async () => {
      await clickExplorerRefresh(observer);
      await sweep.wait();
      await within(
        await selectContainerAndWaitForItemTable(observer, "Canary A"),
      ).findByRole("button", { name: PEER_NOTE }, { timeout: 20_000 });
      await waitForLifecycleQuiet();
    },
  });
  expectLifecycleReads(requests);
  // Count the whole window, but prove it contains only the observer's traffic.
  expect(
    requests.every(
      (request) =>
        request.authorization === `Bearer ${observerSdk.session.authToken}`,
    ),
  ).toBe(true);
  await expectNoLateLifecycleRequests();
  await unmountLifecyclePane({
    engineClient: () => engineClients.get("left") ?? null,
    pane: observer,
    sdk: () => observerSdk,
    view,
  });
}, 120_000);
