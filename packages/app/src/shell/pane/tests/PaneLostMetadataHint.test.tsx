import { afterEach, expect, test } from "bun:test";
import type {
  ContainerContentsStore,
  EngineClient,
  Tearleads,
} from "@tearleads/client-sdk";
import { waitFor } from "@testing-library/react";
import invariant from "invariant";
import { useEffect } from "react";
import { ContainerTreeProbe } from "../../../../test/helpers/dual-pane/ContainerTreeProbe";
import {
  generatePaneKeyPairFromMenu,
  getExplorerSidebarItemsByName,
  getPaneRoot,
  getPaneUserId,
  readPaneRecoveryKey,
  renderDualPane,
  restorePaneFromRecoveryKey,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import { openExplorer } from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import { requestPath } from "../../../../test/helpers/dualPaneRequestSummary";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  expectLifecycleNotes,
  expectNoLateLifecycleRequests,
  observeReconnectSweep,
  renderLifecyclePane,
  seedLifecycleTree,
  setLifecycleNetworkMode,
  trackEngineLifecycle,
  unmountLifecyclePane,
  waitForLifecycleConnection,
  waitForLifecycleDisconnect,
} from "../../../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  waitForPaneRuntimeToSettle,
  waitForPersistedPaneLocalIdentity,
} from "../../../../test/helpers/paneTestUtils";
import { createPersistedPaneStorage } from "../../../../test/helpers/persistedPaneStorage";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { type PaneSide, usePaneSide } from "../dual-pane";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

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

/** Two sessions of one identity, each with its own database and socket. */
async function renderSameIdentityPanes() {
  const sdks = new Map<PaneSide, Tearleads>();
  const engineClients = new Map<PaneSide, EngineClient | null>();
  const trees = new Map<PaneSide, ContainerContentsStore>();
  const view = renderDualPane({
    autoProvisionRight: false,
    children: (
      <>
        <ContainerTreeProbe trees={trees} />
        <PeerSdkProbe engineClients={engineClients} sdks={sdks} />
      </>
    ),
  });
  const observer = getPaneRoot(view, "left");
  const peer = getPaneRoot(view, "right");
  await seedLifecycleTree(observer);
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
  await waitForLifecycleConnection(observerSdk, 1, observerEngine);
  await waitForLifecycleConnection(peerSdk, 1, peerEngine);
  return {
    observer,
    observerEngine,
    observerSdk,
    peer,
    peerEngine,
    peerSdk,
    peerTree: trees.get("right") ?? null,
    view,
  };
}

/** The peer renames a folder and waits until the server accepted the edit. */
async function renameOnPeer(
  peerSdk: Tearleads,
  from: string,
  to: string,
  peerTree?: ContainerContentsStore | null,
  peerEngine?: EngineClient | null,
) {
  let nodeId: string | null = null;
  let metadataDocumentId: string | null = null;
  if (peerEngine) {
    const res = await peerEngine.dispatch({ method: "listContainers" });
    invariant(res.kind === "containers", "Expected peer container listing.");
    const found = res.containers.find((node) => node.displayName === from);
    nodeId = found?.id ?? null;
    metadataDocumentId = found?.metadataDocumentId ?? found?.id ?? null;
  }
  const tree = peerTree ?? peerSdk.containerContents.openTree();
  if (!nodeId) {
    const found = tree.getSnapshot().nodes.find(({ name }) => name === from);
    nodeId = found?.id ?? null;
    metadataDocumentId = found?.metadataDocumentId ?? found?.id ?? null;
  }
  invariant(nodeId, `Expected the peer to hold ${from}`);
  const syncDocId = metadataDocumentId ?? nodeId;
  const start = listProxiedApiRequests().length;
  if (peerTree) {
    expect(await peerTree.renameContainer(nodeId, to)).not.toBeNull();
  } else if (peerEngine) {
    await peerEngine.dispatch({
      method: "renameContainer",
      params: {
        containerId: nodeId,
        name: to,
      },
    });
  } else {
    expect(await tree.renameContainer(nodeId, to)).not.toBeNull();
  }
  await waitFor(() => {
    expect(
      listProxiedApiRequests()
        .slice(start)
        .some(
          (request) =>
            request.method === "POST" &&
            request.status === 200 &&
            request.authorization === `Bearer ${peerSdk.session.authToken}` &&
            requestPath(request.url) === `/documents/${syncDocId}/sync`,
        ),
    ).toBe(true);
  });
  await waitForPaneRuntimeToSettle();
}

test("reconnect shows a folder a peer renamed while this session was disconnected", async () => {
  useTestApiAppHandlers();
  const {
    observer,
    observerEngine,
    observerSdk,
    peerEngine,
    peerSdk,
    peerTree,
    view,
  } = await renderSameIdentityPanes();
  using sweep = observeReconnectSweep(observerSdk, observerEngine);
  await setLifecycleNetworkMode(observer, true);
  await waitForLifecycleDisconnect(observerSdk, observerEngine);
  await renameOnPeer(
    peerSdk,
    "Canary A",
    "Renamed while away",
    peerTree,
    peerEngine,
  );
  await expectNoLateLifecycleRequests();
  expect(getExplorerSidebarItemsByName(observer, "Canary A")).toHaveLength(1);

  await setLifecycleNetworkMode(observer, false);
  await waitForLifecycleConnection(observerSdk, 2, observerEngine);
  await sweep.wait();
  await expectRenamedFolder(observer);
  await unmountLifecyclePane({
    engineClient: () => observerEngine,
    pane: observer,
    sdk: () => observerSdk,
    view,
  });
  await expectNoLateLifecycleRequests();
}, 90_000);

/** The renamed folder, and not its old name, is in this pane's sidebar. */
async function expectRenamedFolder(pane: HTMLElement) {
  await waitFor(
    () => {
      expect(
        getExplorerSidebarItemsByName(pane, "Renamed while away"),
      ).toHaveLength(1);
      expect(getExplorerSidebarItemsByName(pane, "Canary A")).toHaveLength(0);
    },
    { timeout: 10_000 },
  );
}

test("restart shows a folder a peer renamed while this session was closed", async () => {
  useTestApiAppHandlers();
  const storage = createPersistedPaneStorage();
  const namespace = `lost-metadata-hint-${crypto.randomUUID()}`;
  const hostConfig = createTestHostConfig({
    autoProvisionIdentity: true,
    localIdentityNamespace: namespace,
  }).withOverrides(storage.hostOverrides());
  const first = renderLifecyclePane(hostConfig);
  await seedLifecycleTree(first.pane);
  await waitForLifecycleConnection(first.sdk(), 1, first.engineClient());
  await waitForPersistedPaneLocalIdentity(namespace);
  const recoveryKey = await readPaneRecoveryKey(first.pane);
  await unmountLifecyclePane(first);

  // Another device of the same identity renames the folder while the first
  // one is closed, so no hint can reach it.
  const peer = renderLifecyclePane(
    createTestHostConfig({
      localIdentityNamespace: `lost-metadata-hint-peer-${crypto.randomUUID()}`,
    }),
  );
  await generatePaneKeyPairFromMenu(peer.pane);
  await restorePaneFromRecoveryKey(peer.pane, recoveryKey);
  await openExplorer(peer.pane);
  await expectLifecycleNotes(peer.pane);
  await renameOnPeer(
    peer.sdk(),
    "Canary A",
    "Renamed while away",
    null,
    peer.engineClient(),
  );
  await unmountLifecyclePane(peer);

  const restarted = renderLifecyclePane(hostConfig);
  await waitForSinglePaneProvisioning(restarted.pane);
  await waitForLifecycleConnection(restarted.sdk(), 1, restarted.engineClient);
  await openExplorer(restarted.pane);
  await expectRenamedFolder(restarted.pane);
  await unmountLifecyclePane(restarted);
  await expectNoLateLifecycleRequests();
}, 120_000);
