import { afterEach, expect, test } from "bun:test";
import type {
  ContainerContentsStore,
  EngineClient,
  Tearleads,
} from "@tearleads/client-sdk";
import { sha256Hex } from "@tearleads/crypto";
import { cleanup, fireEvent, within } from "@testing-library/react";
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
import { waitForPersonalBootstrap } from "../../../../test/helpers/identity/waitForPersonalBootstrap";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { requestPath } from "../../../../test/helpers/pane/dualPaneRequestSummary";
import {
  getLifecycleConnectionGeneration,
  observeReconnectSweep,
  setLifecycleNetworkMode,
  trackEngineLifecycle,
  waitForLifecycleConnection,
  waitForLifecycleDisconnect,
} from "../../../../test/helpers/pane/paneLifecycleTestUtils";
import { waitForCondition } from "../../../../test/helpers/waitForCondition";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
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

function SdkProbe({
  engineClients,
  sdks,
}: {
  engineClients: Map<PaneSide, EngineClient | null>;
  sdks: Map<PaneSide, Tearleads>;
}) {
  const side = usePaneSide();
  sdks.set(side, useTearleads());
  const engineClient = useIdentityEngineClient();
  trackEngineLifecycle(engineClient);
  engineClients.set(side, engineClient);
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
  const engineClients = new Map<PaneSide, EngineClient | null>();
  const view = renderDualPane({
    children: (
      <>
        <ContainerTreeProbe trees={trees} />
        <SdkProbe engineClients={engineClients} sdks={sdks} />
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
  const seedEngine = engineClients.get("left") ?? null;
  const browserEngine = engineClients.get("right") ?? null;
  invariant(seedSdk && browserSdk, "Expected both pane SDKs");
  invariant(seedEngine && browserEngine, "Expected both pane engines");
  await waitForLifecycleConnection(seedSdk, 1, seedEngine);
  await waitForLifecycleConnection(browserSdk, 1, browserEngine);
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

  return {
    browserEngine,
    browserPane,
    browserSdk,
    containerId,
    seedEngine,
    seedPane,
    seedSdk,
  };
}

async function seedDocumentWithoutBinding(
  seedEngine: EngineClient,
  browserEngine: EngineClient,
  containerId: string,
  organizationId: string,
) {
  const localId = crypto.randomUUID();
  const saved = await seedEngine.dispatch({
    method: "saveDocument",
    params: {
      attachments: [
        {
          byteLength: ATTACHMENT_BYTES.byteLength,
          contentSha256: sha256Hex(ATTACHMENT_BYTES),
          mimeType: "application/pdf",
          name: ATTACHMENT_NAME,
          slotId: ATTACHMENT_SLOT_ID,
        },
      ],
      containerId,
      documentKind: "note",
      localId,
      organizationId,
      text: SEED_TITLE,
    },
  });
  invariant(saved.kind === "documentSaved", "Expected document save.");

  let documentId: string | null = null;
  await waitForCondition(
    async () => {
      const summary = await seedEngine.dispatch({
        localId,
        method: "loadDocumentSummary",
      });
      if (summary.kind === "documentSummary" && summary.document?.documentId) {
        documentId = summary.document.documentId;
        return true;
      }
      return false;
    },
    "Seed pane did not promote the seeded document.",
    SYNC_TIMEOUT_MS,
  );
  invariant(documentId, "Expected promoted server document ID.");
  const remoteDocumentId = documentId;

  // Wait until the browser pane discovers and pulls the seeded document in the
  // background BEFORE any attachment blob is uploaded or bound (reproducing
  // the two-phase CLI Continuity seed race).
  await waitForCondition(
    async () => {
      const list = await browserEngine.dispatch({
        method: "listAllDocuments",
      });
      return (
        list.kind === "allDocuments" &&
        list.result.documents.some(
          (row) =>
            row.documentId === remoteDocumentId && row.title === SEED_TITLE,
        )
      );
    },
    "Browser pane did not pull the seeded document text in the background.",
    SYNC_TIMEOUT_MS,
  );
  expect(await settleSync()).toBe(true);

  const blobsBeforeBind = await browserEngine.dispatch({
    method: "listBlobInfo",
  });
  invariant(
    blobsBeforeBind.kind === "blobInfoList",
    "Expected browser blob info.",
  );
  const heldBeforeBind = blobsBeforeBind.result.rows.flatMap((row) =>
    row.references.filter(
      (reference) =>
        reference.documentId === remoteDocumentId &&
        reference.slotId === ATTACHMENT_SLOT_ID,
    ),
  );
  expect(heldBeforeBind).toEqual([]);

  return { documentId: remoteDocumentId, seedLocalId: localId };
}

async function uploadAndBindSeedAttachment(input: {
  readonly containerId: string;
  readonly documentId: string;
  readonly organizationId: string;
  readonly seedEngine: EngineClient;
  readonly seedLocalId: string;
}) {
  const storageKey = `seed-blob-${crypto.randomUUID()}`;
  const written = await input.seedEngine.dispatch({
    bytes: ATTACHMENT_BYTES,
    method: "writeBlob",
    storageKey,
  });
  invariant(written.kind === "blobWritten", "Expected blob write.");
  const bindStart = listProxiedApiRequests().length;
  const saved = await input.seedEngine.dispatch({
    method: "saveDocument",
    params: {
      attachments: [
        {
          byteLength: ATTACHMENT_BYTES.byteLength,
          contentSha256: sha256Hex(ATTACHMENT_BYTES),
          mimeType: "application/pdf",
          name: ATTACHMENT_NAME,
          slotId: ATTACHMENT_SLOT_ID,
          storageKey,
        },
      ],
      containerId: input.containerId,
      documentId: input.documentId,
      documentKind: "note",
      localId: input.seedLocalId,
      organizationId: input.organizationId,
      text: SEED_TITLE,
    },
  });
  invariant(saved.kind === "documentSaved", "Expected attachment save.");
  await input.seedEngine.dispatch({
    documentId: input.documentId,
    localId: input.seedLocalId,
    method: "syncRequestAttachmentSync",
  });
  await waitForCondition(
    () =>
      listProxiedApiRequests()
        .slice(bindStart)
        .some(
          (request) =>
            request.method === "POST" &&
            request.status === 200 &&
            /^\/blobs\/[^/]+\/attachment-bindings$/u.test(
              requestPath(request.url),
            ),
        ),
    "Seed pane did not upload and bind the attachment blob.",
    SYNC_TIMEOUT_MS,
  );
}

async function findHydratedAttachmentStorageKey(
  engine: EngineClient,
  documentId: string,
): Promise<string | null> {
  const blobs = await engine.dispatch({ method: "listBlobInfo" });
  if (blobs.kind !== "blobInfoList") return null;
  for (const row of blobs.result.rows) {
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
    const {
      browserEngine,
      browserPane,
      browserSdk,
      containerId,
      seedEngine,
      seedSdk,
    } = await setupSameIdentityPanes();
    const organizationId = seedSdk.session.organizationId;
    invariant(organizationId, "Expected seed organization ID.");
    const { documentId, seedLocalId } = await seedDocumentWithoutBinding(
      seedEngine,
      browserEngine,
      containerId,
      organizationId,
    );

    // Phase 2: upload and bind the attachment while the browser pane has never
    // opened Explorer or the document.
    await uploadAndBindSeedAttachment({
      containerId,
      documentId,
      organizationId,
      seedEngine,
      seedLocalId,
    });

    let storageKey: string | null = null;
    await waitForCondition(
      async () => {
        storageKey = await findHydratedAttachmentStorageKey(
          browserEngine,
          documentId,
        );
        return storageKey !== null;
      },
      "Browser pane did not hydrate the seeded attachment in the background without opening the document.",
      SYNC_TIMEOUT_MS,
    );
    invariant(storageKey, "Expected hydrated attachment storage key.");
    const readRes = await browserEngine.dispatch({
      method: "readBlob",
      storageKey,
    });
    invariant(readRes.kind === "blobRead", "Expected hydrated blob read.");
    expect(readRes.bytes).toEqual(ATTACHMENT_BYTES);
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
    const {
      browserEngine,
      browserPane,
      browserSdk,
      containerId,
      seedEngine,
      seedSdk,
    } = await setupSameIdentityPanes();
    const organizationId = seedSdk.session.organizationId;
    invariant(organizationId, "Expected seed organization ID.");
    const { documentId, seedLocalId } = await seedDocumentWithoutBinding(
      seedEngine,
      browserEngine,
      containerId,
      organizationId,
    );

    const generationBeforeOffline = getLifecycleConnectionGeneration(
      browserSdk,
      browserEngine,
    );
    using sweep = observeReconnectSweep(browserSdk, browserEngine);
    await setLifecycleNetworkMode(browserPane, true);
    await waitForLifecycleDisconnect(browserSdk, browserEngine);

    // Bind while the browser pane is offline so it misses the realtime hint.
    await uploadAndBindSeedAttachment({
      containerId,
      documentId,
      organizationId,
      seedEngine,
      seedLocalId,
    });
    expect(await settleSync()).toBe(true);

    // Reconnecting catches up and downloads the missing attachment in the
    // background, still without opening Explorer or the document.
    await setLifecycleNetworkMode(browserPane, false);
    await waitForLifecycleConnection(
      browserSdk,
      generationBeforeOffline + 1,
      browserEngine,
    );
    await sweep.wait();

    let storageKey: string | null = null;
    await waitForCondition(
      async () => {
        storageKey = await findHydratedAttachmentStorageKey(
          browserEngine,
          documentId,
        );
        return storageKey !== null;
      },
      "Browser pane did not hydrate the missing attachment in the background after reconnect.",
      SYNC_TIMEOUT_MS,
    );
    invariant(storageKey, "Expected hydrated attachment storage key.");
    const readRes = await browserEngine.dispatch({
      method: "readBlob",
      storageKey,
    });
    invariant(readRes.kind === "blobRead", "Expected hydrated blob read.");
    expect(readRes.bytes).toEqual(ATTACHMENT_BYTES);
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS * 2,
);
