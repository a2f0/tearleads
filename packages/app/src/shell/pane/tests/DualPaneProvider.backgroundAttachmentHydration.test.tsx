import { afterEach, expect, test } from "bun:test";
import {
  type ContainerContentsStore,
  resolveDocumentCreateAuthor,
  type Tearleads,
} from "@tearleads/client-sdk";
import { sha256Hex } from "@tearleads/crypto";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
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
  selectContainerAndWaitForItemTable,
  waitForDualPaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  createChildContainer,
  openExplorer,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import { requestPath } from "../../../../test/helpers/dualPaneRequestSummary";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  observeReconnectSweep,
  setLifecycleNetworkMode,
  waitForLifecycleConnection,
} from "../../../../test/helpers/paneLifecycleTestUtils";
import { waitForCondition } from "../../../../test/helpers/waitForCondition";
import { waitForPersonalBootstrap } from "../../../../test/helpers/waitForPersonalBootstrap";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { type PaneSide, usePaneSide } from "../dual-pane";

const SEED_FOLDER = "Continuity Assets";
const SEED_TITLE = "Continuity Policy";
const ATTACHMENT_NAME = "policy.pdf";
const ATTACHMENT_SLOT_ID = "slot-policy-pdf";
const ATTACHMENT_BYTES = new TextEncoder().encode(
  "%PDF-1.4\nContinuity seeded attachment payload\n%%EOF\n",
);
const SYNC_TIMEOUT_MS = 20_000;

afterEach(async () => {
  cleanup();
  globalThis.localStorage.clear();
  await resetMockServer();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

function SdkProbe({ sdks }: { sdks: Map<PaneSide, Tearleads> }) {
  sdks.set(usePaneSide(), useTearleads());
  return null;
}

async function settleSync(): Promise<boolean> {
  return settleAppTestRuntimeInAct({
    apiQuietMs: POST_SHARE_NETWORK_IDLE_QUIET_MS,
    timeoutMs: POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
  });
}

async function setupSameIdentityPanes() {
  useTestApiAppHandlers();
  const trees = new Map<PaneSide, ContainerContentsStore>();
  const sdks = new Map<PaneSide, Tearleads>();
  const view = renderDualPane({
    children: (
      <>
        <ContainerTreeProbe trees={trees} />
        <SdkProbe sdks={sdks} />
      </>
    ),
  });
  const seedPane = getPaneRoot(view, "left");
  const browserPane = getPaneRoot(view, "right");
  await waitForDualPaneProvisioning(seedPane, browserPane);
  await waitForPersonalBootstrap(2);

  const founderUserId = getPaneUserId(seedPane);
  const recoveryKey = await readPaneRecoveryKey(seedPane);
  await interact(() => {
    fireEvent.click(
      within(seedPane).getByRole("button", { name: "Close window" }),
    );
  });
  await restorePaneFromRecoveryKey(browserPane, recoveryKey);
  await waitForCondition(
    () => getPaneUserId(browserPane) === founderUserId,
    "Browser pane did not restore the founder identity.",
    SYNC_TIMEOUT_MS,
  );
  const seedSdk = sdks.get("left");
  const browserSdk = sdks.get("right");
  invariant(seedSdk && browserSdk, "Expected both pane SDKs");
  await waitFor(
    () => {
      expect(seedSdk.events.connected).toBe(true);
      expect(browserSdk.events.connected).toBe(true);
    },
    { timeout: SYNC_TIMEOUT_MS },
  );
  expect(await settleSync()).toBe(true);

  await openExplorer(seedPane);
  await createChildContainer(seedPane, SEED_FOLDER);
  await waitForCondition(
    () =>
      trees
        .get("right")
        ?.getSnapshot()
        .nodes.some((node) => node.name === SEED_FOLDER) === true,
    "Browser pane did not discover the seed folder.",
    SYNC_TIMEOUT_MS,
  );
  const containerId = trees
    .get("left")
    ?.getSnapshot()
    .nodes.find((node) => node.name === SEED_FOLDER)?.id;
  invariant(containerId, "Expected the seed folder container id.");
  expect(await settleSync()).toBe(true);

  return { browserPane, browserSdk, containerId, seedPane, seedSdk };
}

async function seedDocumentWithoutBinding(
  seedSdk: Tearleads,
  browserSdk: Tearleads,
  containerId: string,
) {
  const documentId = crypto.randomUUID();
  const receipt = await seedSdk.documents.createSeeded({
    containerId,
    documentId,
    initialAttachments: [
      {
        byteLength: ATTACHMENT_BYTES.byteLength,
        contentSha256: sha256Hex(ATTACHMENT_BYTES),
        mimeType: "application/pdf",
        name: ATTACHMENT_NAME,
        slotId: ATTACHMENT_SLOT_ID,
      },
    ],
    initialText: SEED_TITLE,
  });
  invariant(receipt !== "purged", "Unexpected purged receipt for fresh seed");
  const [summary] = await seedSdk.containerContents
    .documentQueries()
    .upsertDiscoveredDocuments([receipt]);
  invariant(summary, "Expected local summary for seeded document.");

  // Wait until the browser pane discovers and pulls the seeded document in the
  // background BEFORE any attachment blob is uploaded or bound (reproducing
  // the two-phase CLI Continuity seed race).
  await waitForCondition(
    async () => {
      const list = await browserSdk.documents.list();
      return (
        list?.rows.some(
          (row) => row.documentId === documentId && row.title === SEED_TITLE,
        ) === true
      );
    },
    "Browser pane did not pull the seeded document text in the background.",
    SYNC_TIMEOUT_MS,
  );
  expect(await settleSync()).toBe(true);

  const blobsBeforeBind = await browserSdk.containerContents.listBlobInfo();
  const heldBeforeBind = blobsBeforeBind.rows.flatMap((row) =>
    row.references.filter(
      (reference) =>
        reference.documentId === documentId &&
        reference.slotId === ATTACHMENT_SLOT_ID,
    ),
  );
  expect(heldBeforeBind).toEqual([]);

  return { documentId, seedLocalId: summary.id };
}

async function uploadAndBindSeedAttachment(input: {
  readonly containerId: string;
  readonly documentId: string;
  readonly seedLocalId: string;
  readonly seedSdk: Tearleads;
}) {
  const links = input.seedSdk.containerContents.documentLinks();
  const store = links.openDocument({
    containerId: input.containerId,
    documentId: input.documentId,
    localId: input.seedLocalId,
  });
  expect(await store.ensureInitialized()).toBe(true);
  expect(await store.requestRemoteSyncAndWait()).toBe(true);
  const runtime = links.documentRuntime(input.containerId);
  const author = resolveDocumentCreateAuthor(runtime);
  invariant(author, "Expected a seed writer identity.");
  const uploaded = await runtime.blobAttachments.uploadDocumentAttachment({
    author,
    bytes: ATTACHMENT_BYTES,
    documentId: input.documentId,
    expectedBindingId: null,
    isRemoteSyncBlocked: runtime.util.isRemoteSyncBlocked,
    resolveProjectionUserKey: links.resolveProjectionUserKey,
    slotId: ATTACHMENT_SLOT_ID,
    verifiedDocumentVersion: async () => {
      expect(await store.requestRemoteSyncAndWait()).toBe(true);
      return store.getSnapshot().versionVector ?? null;
    },
    warmReferencedPrincipalPolicies: runtime.principalPolicies.createWarmer(),
  });
  expect(uploaded).not.toBeNull();
}

async function findHydratedAttachmentStorageKey(
  sdk: Tearleads,
  documentId: string,
): Promise<string | null> {
  const blobs = await sdk.containerContents.listBlobInfo();
  for (const row of blobs.rows) {
    const match = row.references.find(
      (reference) =>
        reference.documentId === documentId &&
        reference.slotId === ATTACHMENT_SLOT_ID &&
        reference.attachmentKind === "local",
    );
    if (match) return match.storageKey;
  }
  return null;
}

test(
  "a second session hydrates a seeded attachment in the background after the bind lands post-pull",
  async () => {
    const { browserPane, browserSdk, containerId, seedSdk } =
      await setupSameIdentityPanes();
    const { documentId, seedLocalId } = await seedDocumentWithoutBinding(
      seedSdk,
      browserSdk,
      containerId,
    );

    // Phase 2: upload and bind the attachment while the browser pane has never
    // opened Explorer or the document.
    await uploadAndBindSeedAttachment({
      containerId,
      documentId,
      seedLocalId,
      seedSdk,
    });

    let storageKey: string | null = null;
    await waitForCondition(
      async () => {
        storageKey = await findHydratedAttachmentStorageKey(
          browserSdk,
          documentId,
        );
        return storageKey !== null;
      },
      "Browser pane did not hydrate the seeded attachment in the background without opening the document.",
      SYNC_TIMEOUT_MS,
    );
    invariant(storageKey, "Expected hydrated attachment storage key.");
    const hydratedBytes = await browserSdk.blobs.store.readBytes(storageKey);
    expect(hydratedBytes).toEqual(ATTACHMENT_BYTES);
    expect(await settleSync()).toBe(true);

    // Opening the document in Explorer renders immediately without triggering
    // an extra document sync for the already-hydrated attachment.
    const requestIndexBeforeOpen = listProxiedApiRequests().length;
    await openExplorer(browserPane);
    const table = await selectContainerAndWaitForItemTable(
      browserPane,
      SEED_FOLDER,
    );
    const docButton = await within(table).findByRole(
      "button",
      { name: SEED_TITLE },
      { timeout: SYNC_TIMEOUT_MS },
    );
    await interact(() => {
      fireEvent.click(docButton);
    });
    expect(await settleSync()).toBe(true);

    const browserSyncsOnOpen = listProxiedApiRequests()
      .slice(requestIndexBeforeOpen)
      .filter(
        (request) =>
          request.authorization === `Bearer ${browserSdk.session.authToken}` &&
          request.method === "POST" &&
          requestPath(request.url) === `/documents/${documentId}/sync`,
      );
    expect(browserSyncsOnOpen).toEqual([]);
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS * 2,
);

test(
  "a second session hydrates a seeded attachment on reconnect when the bind event arrived while offline",
  async () => {
    const { browserPane, browserSdk, containerId, seedSdk } =
      await setupSameIdentityPanes();
    const { documentId, seedLocalId } = await seedDocumentWithoutBinding(
      seedSdk,
      browserSdk,
      containerId,
    );

    const generationBeforeOffline = browserSdk.events.connectionGeneration;
    using sweep = observeReconnectSweep(browserSdk);
    await setLifecycleNetworkMode(browserPane, true);
    await waitFor(() => expect(browserSdk.events.connected).toBe(false));

    // Bind while the browser pane is offline so it misses the realtime hint.
    await uploadAndBindSeedAttachment({
      containerId,
      documentId,
      seedLocalId,
      seedSdk,
    });
    expect(await settleSync()).toBe(true);

    // Reconnecting catches up and downloads the missing attachment in the
    // background, still without opening Explorer or the document.
    await setLifecycleNetworkMode(browserPane, false);
    await waitForLifecycleConnection(browserSdk, generationBeforeOffline + 1);
    await sweep.wait();

    let storageKey: string | null = null;
    await waitForCondition(
      async () => {
        storageKey = await findHydratedAttachmentStorageKey(
          browserSdk,
          documentId,
        );
        return storageKey !== null;
      },
      "Browser pane did not hydrate the missing attachment in the background after reconnect.",
      SYNC_TIMEOUT_MS,
    );
    invariant(storageKey, "Expected hydrated attachment storage key.");
    const hydratedBytes = await browserSdk.blobs.store.readBytes(storageKey);
    expect(hydratedBytes).toEqual(ATTACHMENT_BYTES);
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS * 2,
);
