import { afterEach, expect, spyOn, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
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
  renderLifecyclePane,
  seedLifecycleTree,
  unmountLifecyclePane,
  waitForLifecycleConnection,
  waitForLifecycleQuiet,
} from "../../../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  waitForPaneRuntimeToSettle,
} from "../../../../test/helpers/paneTestUtils";
import type { ProxiedApiRequestBudget } from "../../../../test/helpers/proxiedApiRequestBudget";
import { measureWorkflowRequests } from "../../../../test/helpers/workflowRequestBudget";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { type PaneSide, usePaneSide } from "../dual-pane";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const REBUILD_ACTION = "Rebuild Sync State";

/**
 * Observe, never invoke, the reconciler sweep Explorer's Refresh or Rebuild
 * starts, so a measurement ends after the sweep rather than at the click.
 */
function observeRefreshSweep(
  sdk: Tearleads,
  method: "catchUpNow" | "reconcileNow",
) {
  const sweep = spyOn(sdk.deviceFirst.open().reconciler, method);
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
  sdk: Tearleads,
  input: { label: string; budget: ProxiedApiRequestBudget },
) {
  using sweep = observeRefreshSweep(sdk, "catchUpNow");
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

test("Refresh on a settled pane costs one tree crawl; Rebuild lists and revalidates everything", async () => {
  useTestApiAppHandlers();
  const fixture = renderLifecyclePane(undefined, {
    engineRuntimeMode: "legacy",
  });
  await seedLifecycleTree(fixture.pane);
  const sdk = fixture.sdk();
  await waitForLifecycleConnection(sdk, 1);
  await waitForLifecycleQuiet();
  // Rebuild is a repair offered only with the sync diagnostics.
  expect(queryRebuildAction(fixture.pane)).toBe(null);

  await measureRefresh(fixture.pane, sdk, {
    label: "first explorer refresh after local creates",
    budget: {
      // Measured 2 in every run, with no headroom: the reconnect's catch-up
      // without its ticket. Bytes keep about 15% headroom.
      total: 2,
      bodyBytes: { request: 1_700, response: 7_900 },
      byRequest: {
        // One crawl from each lane's watermark, re-listing the root lane.
        "POST /containers/parent-lanes/query": 1,
        // The lanes this device's own creates republished, owed one listing
        // that finds nothing new.
        "POST /containers/documents/query": 1,
        ...NO_READS,
      },
    },
  });
  await measureRefresh(fixture.pane, sdk, {
    label: "explorer refresh with nothing changed",
    budget: {
      // Measured 1 in every run: the crawl is served no folder's row, so no
      // document lane is listed, at any size.
      total: 1,
      bodyBytes: { request: 1_350, response: 1_950 },
      byRequest: {
        "POST /containers/parent-lanes/query": 1,
        "POST /containers/documents/query": 0,
        ...NO_READS,
      },
    },
  });

  await clickExplorerFileMenuItem(fixture.pane, "Sync Lanes");
  {
    using sweep = observeRefreshSweep(sdk, "reconcileNow");
    const requests = await measureWorkflowRequests({
      label: "explorer rebuild with nothing changed",
      budget: {
        // Measured 9 in every run, with no headroom. It grows with the
        // account: one read-only sync for every registered document.
        total: 9,
        bodyBytes: { request: 5_800, response: 12_400 },
        byRequest: {
          // The tree from scratch, in one crawl at this size.
          "POST /containers/parent-lanes/query": 1,
          // Every known lane, 32 to a request.
          "POST /containers/documents/query": 1,
          "POST /containers/writer-projections/query": 0,
          "POST /documents/writer-projections/query": 0,
          // One read-only sync for every registered document, seven here,
          // though nothing moved.
          "POST /documents/:documentId/sync": 7,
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
  }
  await expectNoLateLifecycleRequests();
  await expectLifecycleNotes(fixture.pane);
  await unmountLifecyclePane(fixture);
}, 90_000);

function PeerSdkProbe({ sdks }: { sdks: Map<PaneSide, Tearleads> }) {
  const sdk = useTearleads();
  const side = usePaneSide();
  useEffect(() => {
    sdks.set(side, sdk);
  }, [sdks, side, sdk]);
  return null;
}

const PEER_NOTE = "Peer note with a lost hint";

test("Refresh recovers a peer's note whose hints were lost on a connected socket", async () => {
  useTestApiAppHandlers();
  const sdks = new Map<PaneSide, Tearleads>();
  const view = renderDualPane({
    autoProvisionRight: false,
    children: <PeerSdkProbe sdks={sdks} />,
    engineRuntimeMode: "legacy",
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
  await waitForLifecycleConnection(observerSdk, 1);
  await waitForLifecycleConnection(peerSdk, 1);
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
          /^\/documents\/[^/]+\/sync$/u.test(requestPath(request.url)),
      ),
  ).toBe(true);
  expect(observerSdk.events.connected).toBe(true);
  const observerFolder = await selectContainerAndWaitForItemTable(
    observer,
    "Canary A",
  );
  expect(
    within(observerFolder).queryByRole("button", { name: PEER_NOTE }),
  ).toBe(null);
  await waitForLifecycleQuiet();

  using sweep = observeRefreshSweep(observerSdk, "catchUpNow");
  const requests = await measureWorkflowRequests({
    label: "explorer refresh after a peer note whose hints were lost",
    budget: {
      // Measured 4 in every run, with no headroom.
      total: 4,
      bodyBytes: { request: 3_900, response: 44_000 },
      byRequest: {
        // The crawl is served the folder the note was linked into.
        "POST /containers/parent-lanes/query": 1,
        // Its lane lists the note, which this device's cursor does not cover.
        "POST /containers/documents/query": 1,
        // The note's head is new to this device.
        "POST /documents/writer-projections/query": 1,
        // The listing owes the note one read; nothing else is read again.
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
  await unmountLifecyclePane({ view, pane: observer, sdk: () => observerSdk });
}, 120_000);
