import {
  createDocumentHeadLinkSetLoader,
  type DocumentStore,
  deriveStableDocumentId,
  getOrCreateDomainSyncCoordinator,
} from "@tearleads/client-sdk";
import type { ContinuityAssets } from "../../document-types/continuity/continuityAssets";
import { captureContinuityScope } from "../../document-types/continuity/continuityScope";
import { writeContinuityDocument } from "../../document-types/continuity/writeContinuityDocument";
import { loadFolderTree } from "./folderTree";
import { seedLocalId } from "./seedAccount";
import {
  type SeedSession,
  throwIfSeedAborted,
  waitForIdleWithAbort,
} from "./seedSession";

type SeedDocument = Parameters<typeof writeContinuityDocument>[0]["document"];

/** What every seeded document of one run shares. */
export interface SeedRun<TSession extends SeedSession = SeedSession> {
  readonly assertCurrent: () => void;
  readonly datasetSha256: string;
  /** Folders a seeded document may already sit in; grows as folders load. */
  readonly folders: Set<string>;
  readonly lookup: ReturnType<typeof createDocumentHeadLinkSetLoader>;
  readonly readAttachment: ContinuityAssets["readAttachment"];
  readonly rootId: string;
  readonly session: TSession;
  readonly signingPrivateKey: Uint8Array;
}

export function createSeedRun<TSession extends SeedSession>(
  session: TSession,
  input: Omit<SeedRun<TSession>, "session" | "lookup" | "assertCurrent">,
): SeedRun<TSession> {
  const { sdk } = session;
  return {
    ...input,
    session,
    lookup: createDocumentHeadLinkSetLoader(
      sdk.containerContents.workflowRuntime(),
    ),
    assertCurrent: captureContinuityScope(sdk).assertCurrent,
  };
}

/** A fixture's stable local and document IDs in this account and dataset. */
export async function seedDocumentIds(run: SeedRun, key: string) {
  const localId = seedLocalId(
    run.signingPrivateKey,
    run.rootId,
    run.datasetSha256,
    key,
  );
  return { localId, documentId: await deriveStableDocumentId(localId) };
}

async function findSeedPlacement(run: SeedRun, documentId: string) {
  const { session, folders, assertCurrent } = run;
  const { sdk } = session;
  const head = await run.lookup(documentId, undefined, session.userId);
  if (head === "not-found") {
    return undefined;
  }
  if (
    head?.organizationId === sdk.session.organizationId &&
    !head.linkedContainerIds.some((id) => folders.has(id))
  ) {
    const { nodes } = await loadFolderTree(session);
    for (const node of nodes) {
      if (node.organizationId === head.organizationId) folders.add(node.id);
    }
  }
  const containerId = head?.linkedContainerIds.find((id) => folders.has(id));
  if (
    !containerId ||
    !head?.accessStateHash ||
    head.organizationId !== sdk.session.organizationId
  ) {
    throw new Error("Could not verify seed document placement.");
  }
  assertCurrent();
  // The timestamp belongs only to this run's local discovery record.
  const [summary] = await sdk.containerContents
    .documentQueries()
    .upsertDiscoveredDocuments(
      [
        {
          documentId,
          containerId,
          createdAt: new Date().toISOString(),
          accessEpoch: head.accessEpoch,
          accessStateHash: head.accessStateHash,
          linkedContainerIds: head.linkedContainerIds,
        },
      ],
      assertCurrent,
    );
  if (!summary || summary.documentId !== documentId) {
    throw new Error("Could not open the verified seed document.");
  }
  return { localId: summary.id, documentId, containerId };
}

/** Waits until the API holds every local edit of the document. */
export async function confirmDocumentSynced(
  session: SeedSession,
  store: DocumentStore,
  documentId: string,
  key: string,
) {
  throwIfSeedAborted(session.signal);
  const coordinator = getOrCreateDomainSyncCoordinator(
    session.sdk.runtime.input().state.domainScope,
  );
  const idle = await waitForIdleWithAbort(
    (options) => coordinator.waitForIdle(options),
    120_000,
    session.signal,
  );
  throwIfSeedAborted(session.signal);
  session.assertNoFailures();
  const localId =
    await session.sdk.documents.findLocalIdByDocumentId(documentId);
  if (!localId) throw new Error("Missing synced document.");
  const state = await session.sdk.containerContents
    .documentQueries()
    .loadDocumentSyncState(localId);
  if (
    !idle ||
    store.hasUnsavedLocalEdits() ||
    store.getSnapshot().documentId !== documentId ||
    state?.status !== "synced"
  ) {
    throw new Error(
      `Could not finish syncing ${key}: ${state?.lastError ?? state?.status ?? "unknown"}.`,
    );
  }
}

/** A seeded document's store, holding what the API holds, and its folder. */
export interface SeededDocument {
  readonly containerId: string;
  readonly store: DocumentStore;
}

/**
 * Writes one fixture into `containerId`, or resumes it wherever an earlier
 * run left it, and waits until the API holds it. Returns its store and the
 * folder it is in, or "purged" when the account permanently deleted it,
 * which the seed then skips.
 */
export async function seedContinuityDocument(
  run: SeedRun,
  document: SeedDocument,
  containerId: string,
): Promise<SeededDocument | "purged"> {
  const { session, assertCurrent } = run;
  const { tracer } = session;
  throwIfSeedAborted(session.signal);
  return tracer.span(`seed ${document.key}`, async () => {
    const ids = await seedDocumentIds(run, document.key);
    const { documentId } = ids;
    const existing = await findSeedPlacement(run, documentId);
    const placement = existing?.containerId ?? containerId;
    throwIfSeedAborted(session.signal);
    assertCurrent();
    const store = await writeContinuityDocument({
      traceAttachment: (event) => tracer.event(`seed ${document.key} ${event}`),
      onRecoveredStaleTarget: () =>
        session.recordExpectedSeedFailure("recovered stale target"),
      onRefusedStaleBind: () =>
        session.recordExpectedSeedFailure("refused stale bind"),
      sdk: session.sdk,
      document,
      containerId: placement,
      localId: ids.localId,
      readAttachment: run.readAttachment,
      existing,
    });
    if (store === "purged") {
      session.recordExpectedSeedFailure("verified purge");
      return "purged";
    }
    await tracer.span(`confirm sync ${document.key}`, () =>
      confirmDocumentSynced(session, store, documentId, document.key),
    );
    return { store, containerId: placement };
  });
}
