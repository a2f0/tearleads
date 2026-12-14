import { afterEach, expect, test } from "bun:test";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { within } from "@testing-library/react";
import invariant from "invariant";
import { useEffect } from "react";
import {
  generatePaneKeyPairFromMenu,
  getPaneRoot,
  getPaneUserId,
  readPaneRecoveryKey,
  renderDualPane,
  restorePaneFromRecoveryKey,
  selectContainerAndWaitForItemTable,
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
  editLifecycleNote,
  expectLifecycleNotes,
  expectNoLateLifecycleRequests,
  lifecycleSyncRequestsBy,
  observeReconnectSweep,
  renderLifecyclePane,
  seedLifecycleTree,
  setLifecycleNetworkMode,
  trackEngineLifecycle,
  unmountLifecyclePane,
  waitForLifecycleConnection,
  waitForLifecycleDisconnect,
  waitForLifecycleQuiet,
} from "../../../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  waitForPersistedPaneLocalIdentity,
} from "../../../../test/helpers/paneTestUtils";
import { createPersistedPaneStorage } from "../../../../test/helpers/persistedPaneStorage";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { type PaneSide, usePaneSide } from "../dual-pane";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const FOLDER = "Canary A";
const NOTE = `Note in ${FOLDER}`;
const EDITED = "Edited while away";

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

async function remoteNoteId(
  sdk: Tearleads,
  title: string,
  engineClient?: EngineClient | null,
): Promise<string> {
  if (engineClient) {
    const res = await engineClient.dispatch({ method: "listAllDocuments" });
    invariant(res.kind === "allDocuments", "Expected engine document listing.");
    const summary = res.result.documents.find((doc) => doc.title === title);
    invariant(summary?.documentId, `Expected a synced note titled ${title}`);
    return summary.documentId;
  }
  const { documentSummariesByContainerId } = sdk.deviceFirst
    .open()
    .view.getSnapshot();
  const summary = [...documentSummariesByContainerId.values()]
    .flat()
    .find((document) => document.title === title);
  invariant(summary?.documentId, `Expected a synced note titled ${title}`);
  return summary.documentId;
}

/** The folder lists the note under its edited text, and not its old one. */
async function expectEditedNote(pane: HTMLElement) {
  const table = await selectContainerAndWaitForItemTable(pane, FOLDER);
  await within(table).findByRole(
    "button",
    { name: EDITED },
    { timeout: 20_000 },
  );
  expect(within(table).queryByRole("button", { name: NOTE })).toBeNull();
}

test("reconnect shows a note a peer edited while this session was disconnected", async () => {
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
  // The observer has listed its own creates, so only the peer's edit can
  // list the note again.
  await waitForLifecycleQuiet();

  const noteIds = {
    edited: await remoteNoteId(observerSdk, NOTE, observerEngine),
    untouched: await remoteNoteId(
      observerSdk,
      "Note in Canary B",
      observerEngine,
    ),
  };

  using sweep = observeReconnectSweep(observerSdk, observerEngine);
  await setLifecycleNetworkMode(observer, true);
  await waitForLifecycleDisconnect(observerSdk, observerEngine);
  await editLifecycleNote(peer, peerSdk, EDITED);
  await expectNoLateLifecycleRequests();

  const reconnected = listProxiedApiRequests().length;
  await setLifecycleNetworkMode(observer, false);
  await waitForLifecycleConnection(observerSdk, 2, observerEngine);
  await sweep.wait();
  await expectEditedNote(observer);
  // The listing that followed the acknowledgement owed the read: the note the
  // peer edited was synced, and the note nobody touched was not.
  await waitForLifecycleQuiet();
  const synced = lifecycleSyncRequestsBy(observerSdk, reconnected).map(
    (request) => requestPath(request.url),
  );
  expect(synced).toContain(`/documents/${noteIds.edited}/sync`);
  expect(synced).not.toContain(`/documents/${noteIds.untouched}/sync`);
  await unmountLifecyclePane({
    engineClient: () => observerEngine,
    pane: observer,
    sdk: () => observerSdk,
    view,
  });
  await expectNoLateLifecycleRequests();
}, 120_000);

test("restart shows a note a peer edited while this session was closed", async () => {
  useTestApiAppHandlers();
  const storage = createPersistedPaneStorage();
  const namespace = `lost-document-hint-${crypto.randomUUID()}`;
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

  // Another device of the same identity edits the note while the first one
  // is closed, so no hint can reach it.
  const peer = renderLifecyclePane(
    createTestHostConfig({
      localIdentityNamespace: `lost-document-hint-peer-${crypto.randomUUID()}`,
    }),
  );
  await generatePaneKeyPairFromMenu(peer.pane);
  await restorePaneFromRecoveryKey(peer.pane, recoveryKey);
  await openExplorer(peer.pane);
  await expectLifecycleNotes(peer.pane);
  await editLifecycleNote(peer.pane, peer.sdk(), EDITED);
  await unmountLifecyclePane(peer);

  const restarted = renderLifecyclePane(hostConfig);
  await waitForSinglePaneProvisioning(restarted.pane);
  await waitForLifecycleConnection(restarted.sdk(), 1, restarted.engineClient);
  await openExplorer(restarted.pane);
  await expectEditedNote(restarted.pane);
  await unmountLifecyclePane(restarted);
  await expectNoLateLifecycleRequests();
}, 120_000);
