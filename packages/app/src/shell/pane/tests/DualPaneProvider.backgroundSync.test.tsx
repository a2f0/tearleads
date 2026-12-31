import { afterEach, expect, test } from "bun:test";
import type {
  ContainerContentsStore,
  EngineClient,
  Tearleads,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent, within } from "@testing-library/react";
import { settleAppTestRuntimeInAct } from "../../../../test/helpers/appRuntimeIdle";
import { ContainerTreeProbe } from "../../../../test/helpers/dual-pane/ContainerTreeProbe";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  getPaneRoot,
  getPaneUserId,
  interact,
  POST_SHARE_NETWORK_IDLE_QUIET_MS,
  POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
  readPaneRecoveryKey,
  renderDualPane,
  restorePaneFromRecoveryKey,
  waitForDualPaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  createChildContainer,
  createNoteInContainer,
  openExplorer,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import { importPeerIntoRoster } from "../../../../test/helpers/dual-pane/dualPaneRosterKit";
import {
  chooseRowAction,
  memberOrganizationRow,
  openSharedWithMe,
  rowShowsStatus,
  sharedWithMeShowsFolder,
} from "../../../../test/helpers/dual-pane/dualPaneSharedWithMeKit";
import {
  openOrgManager,
  shareContainerWithPeer,
} from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import { createPeerIdentityLink } from "../../../../test/helpers/identity/identityLinkFixtures";
import { waitForPersonalBootstrap } from "../../../../test/helpers/identity/waitForPersonalBootstrap";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { requestPath } from "../../../../test/helpers/pane/dualPaneRequestSummary";
import { waitForCondition } from "../../../../test/helpers/waitForCondition";
import { SHARED_WITH_ME_LABELS } from "../../../mini-apps/shared-with-me/labels";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { type PaneSide, usePaneSide } from "../dual-pane";

const SHARED_FOLDER = "Team Folder";
const SHARED_NOTE = "Team note";
const PAUSED_NOTE = "Paused note";
const SYNC_TIMEOUT_MS = 20_000;

afterEach(async () => {
  cleanup();
  globalThis.localStorage.clear();
  await resetMockServer();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

function SdkProbe({
  engineClients,
  sdks,
}: {
  engineClients: Map<PaneSide, EngineClient | null>;
  sdks: Map<PaneSide, Tearleads>;
}) {
  const side = usePaneSide();
  sdks.set(side, useTearleads());
  engineClients.set(side, useIdentityEngineClient());
  return null;
}

interface PeerFolderDocument {
  readonly localId: string;
  readonly title: string;
}

/** The documents the peer's device holds in the shared folder, as stored. */
async function peerFolderDocuments(
  trees: ReadonlyMap<PaneSide, ContainerContentsStore>,
  sdks: ReadonlyMap<PaneSide, Tearleads>,
  engineClients: ReadonlyMap<PaneSide, EngineClient | null>,
): Promise<PeerFolderDocument[]> {
  const containerId =
    trees
      .get("right")
      ?.getSnapshot()
      .nodes.find((node) => node.name === SHARED_FOLDER)?.id ?? null;
  const engineClient = engineClients.get("right");
  if (containerId && engineClient) {
    const res = await engineClient.dispatch({
      containerId,
      method: "listDocuments",
    });
    return res.kind === "documents"
      ? res.documents.map((row) => ({ localId: row.localId, title: row.title }))
      : [];
  }
  const sdk = sdks.get("right");
  if (!containerId || !sdk) return [];
  const window = await sdk.containerContents
    .documentQueries()
    .listContainerDocumentSidebarWindow({ containerId, limit: 10, offset: 0 });
  return window.rows.map((row) => ({ localId: row.localId, title: row.title }));
}

function describeDocuments(documents: readonly PeerFolderDocument[]): string {
  return JSON.stringify(documents.map((document) => document.title));
}

async function remoteContactDocumentIds(
  sdk: Tearleads | undefined,
  engineClient: EngineClient | null | undefined,
): Promise<string[]> {
  if (engineClient) {
    const res = await engineClient.dispatch({
      method: "listAllDocuments",
      options: { documentKind: "contact" },
    });
    return res.kind === "allDocuments"
      ? res.result.documents
          .map((row) => row.documentId)
          .filter((documentId): documentId is string => documentId !== null)
      : [];
  }
  if (!sdk) return [];
  const contacts = await sdk.documents.list({ documentKind: "contact" });
  return (contacts?.rows ?? [])
    .map((row) => row.documentId)
    .filter((documentId): documentId is string => documentId !== null);
}

async function settleSync(): Promise<boolean> {
  return settleAppTestRuntimeInAct({
    apiQuietMs: POST_SHARE_NETWORK_IDLE_QUIET_MS,
    timeoutMs: POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
  });
}

test(
  "a peer that never opens Explorer pulls shared content in the background, except while paused",
  async () => {
    useTestApiAppHandlers();
    const trees = new Map<PaneSide, ContainerContentsStore>();
    const sdks = new Map<PaneSide, Tearleads>();
    const engineClients = new Map<PaneSide, EngineClient | null>();
    const view = renderDualPane({
      children: (
        <>
          <ContainerTreeProbe trees={trees} />
          <SdkProbe engineClients={engineClients} sdks={sdks} />
        </>
      ),
    });
    const founderPane = getPaneRoot(view, "left");
    const peerPane = getPaneRoot(view, "right");
    await waitForDualPaneProvisioning(founderPane, peerPane);
    await waitForPersonalBootstrap(2);

    await importPeerIntoRoster(founderPane, getPaneUserId(peerPane));
    await openExplorer(founderPane);
    await createChildContainer(founderPane, SHARED_FOLDER);
    await createNoteInContainer(founderPane, SHARED_FOLDER, SHARED_NOTE);
    await shareContainerWithPeer(founderPane, SHARED_FOLDER);

    // The peer only ever opens Shared with Me; no Explorer window exists on
    // its side for the whole test.
    await openSharedWithMe(peerPane);
    await waitForCondition(
      () => sharedWithMeShowsFolder(peerPane, SHARED_FOLDER),
      "Shared with Me did not list the shared folder.",
      SYNC_TIMEOUT_MS,
    );
    let documents: PeerFolderDocument[] = [];
    await waitForCondition(
      async () => {
        documents = await peerFolderDocuments(trees, sdks, engineClients);
        return documents.some((document) => document.title === SHARED_NOTE);
      },
      () =>
        `The peer did not pull the shared note's content without Explorer. documents=${describeDocuments(documents)}`,
      SYNC_TIMEOUT_MS,
    );

    await chooseRowAction(
      memberOrganizationRow(peerPane),
      SHARED_WITH_ME_LABELS.pauseSync,
    );
    await waitForCondition(
      () =>
        rowShowsStatus(
          memberOrganizationRow(peerPane),
          SHARED_WITH_ME_LABELS.syncPausedStatus,
        ),
      "The shared folder's organization did not show as paused.",
      SYNC_TIMEOUT_MS,
    );

    // Paused, the founder's new note reaches nothing on the peer's device.
    await createNoteInContainer(founderPane, SHARED_FOLDER, PAUSED_NOTE);
    expect(await settleSync()).toBe(true);
    documents = await peerFolderDocuments(trees, sdks, engineClients);
    expect(documents.map((document) => document.title)).toEqual([SHARED_NOTE]);

    // Resuming catches up in the background, still without Explorer.
    await chooseRowAction(
      memberOrganizationRow(peerPane),
      SHARED_WITH_ME_LABELS.resumeSync,
    );
    await waitForCondition(
      async () => {
        documents = await peerFolderDocuments(trees, sdks, engineClients);
        return documents.some((document) => document.title === PAUSED_NOTE);
      },
      () =>
        `Resuming did not pull the note added while paused. documents=${describeDocuments(documents)}`,
      SYNC_TIMEOUT_MS,
    );
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS * 2,
);

test(
  "a second admin session pulls seeded roster profile names in the background without opening Org Manager",
  async () => {
    useTestApiAppHandlers();
    const sdks = new Map<PaneSide, Tearleads>();
    const engineClients = new Map<PaneSide, EngineClient | null>();
    const view = renderDualPane({
      children: <SdkProbe engineClients={engineClients} sdks={sdks} />,
    });
    const seedSessionPane = getPaneRoot(view, "left");
    const browserPane = getPaneRoot(view, "right");
    await waitForDualPaneProvisioning(seedSessionPane, browserPane);
    await waitForPersonalBootstrap(2);

    const founderUserId = getPaneUserId(seedSessionPane);
    const memberUserId = getPaneUserId(browserPane);
    const memberLink = await createPeerIdentityLink(memberUserId);
    const founderContactDocumentIds = await remoteContactDocumentIds(
      sdks.get("left"),
      engineClients.get("left"),
    );
    expect(founderContactDocumentIds.length).toBeGreaterThanOrEqual(2);

    // Switch the right pane to the same founder identity (matching a browser
    // session running alongside a CLI `tearleads seed --roster` session).
    const recoveryKey = await readPaneRecoveryKey(seedSessionPane);
    await interact(() => {
      fireEvent.click(
        within(seedSessionPane).getByRole("button", { name: "Close window" }),
      );
    });
    await restorePaneFromRecoveryKey(browserPane, recoveryKey);
    await waitForCondition(
      () => getPaneUserId(browserPane) === founderUserId,
      "Browser pane did not restore the founder identity.",
      SYNC_TIMEOUT_MS,
    );
    await waitForCondition(
      () =>
        within(browserPane)
          .getByRole("rowheader", { name: "Web Socket" })
          .closest("tr")
          ?.querySelector("td")
          ?.textContent?.trim() === "connected",
      "Browser pane websocket did not reconnect after identity restore.",
      SYNC_TIMEOUT_MS,
    );
    // Finish the restored session's initial background catch-up (including the
    // founder's own roster profile and self-contact) before mutating the org
    // policy from the first session.
    let restoredContactDocumentIds: string[] = [];
    await waitForCondition(
      async () => {
        restoredContactDocumentIds = await remoteContactDocumentIds(
          sdks.get("right"),
          engineClients.get("right"),
        );
        return founderContactDocumentIds.every((documentId) =>
          restoredContactDocumentIds.includes(documentId),
        );
      },
      () =>
        `Browser pane did not pull founder contacts after restore. expected=${JSON.stringify(founderContactDocumentIds)} actual=${JSON.stringify(restoredContactDocumentIds)}`,
      SYNC_TIMEOUT_MS,
    );
    expect(await settleSync()).toBe(true);

    // Seed a member onto the roster from the first session while the browser
    // pane has never opened Org Manager.
    await importPeerIntoRoster(seedSessionPane, memberUserId, {
      identityLink: memberLink,
      names: { firstName: "Ada", lastName: "Lovelace" },
    });

    // The browser pane discovers and pulls the roster profile document in the
    // background via the Roster Profiles container lane.
    let contactTitles: string[] = [];
    await waitForCondition(
      async () => {
        const rightEngine = engineClients.get("right");
        if (rightEngine) {
          const res = await rightEngine.dispatch({
            method: "listAllDocuments",
            options: { documentKind: "contact" },
          });
          contactTitles =
            res.kind === "allDocuments"
              ? res.result.documents.map((row) => row.title)
              : [];
          return contactTitles.includes("Ada Lovelace");
        }
        const sdk = sdks.get("right");
        if (!sdk) return false;
        const contacts = await sdk.documents.list({ documentKind: "contact" });
        contactTitles = contacts?.rows.map((row) => row.title) ?? [];
        return contactTitles.includes("Ada Lovelace");
      },
      () =>
        `Browser pane did not pull the seeded roster profile in the background. titles=${JSON.stringify(contactTitles)}`,
      SYNC_TIMEOUT_MS,
    );
    expect(await settleSync()).toBe(true);

    // Opening Org Manager on the browser pane reconciles the directory read
    // model and renders the roster name immediately with zero profile syncs.
    const requestCountBeforeOrgManager = listProxiedApiRequests().length;
    await openOrgManager(browserPane);
    await waitForCondition(
      () => {
        const rosterTable = within(browserPane).queryByRole("table", {
          name: "Roster",
        });
        return (
          rosterTable !== null &&
          within(rosterTable).queryByText("Ada Lovelace") !== null
        );
      },
      "Org Manager did not render the background-synced roster profile name.",
      SYNC_TIMEOUT_MS,
    );
    expect(await settleSync()).toBe(true);

    const orgManagerDocumentSyncs = listProxiedApiRequests()
      .slice(requestCountBeforeOrgManager)
      .filter(
        (request) =>
          request.method === "POST" &&
          /^\/documents\/[^/]+\/sync$/u.test(requestPath(request.url)),
      );
    expect(orgManagerDocumentSyncs).toEqual([]);
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS * 2,
);
