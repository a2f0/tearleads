import type {
  DocumentStore,
  PendingWriteQueueItem,
} from "@tearleads/client-sdk";
import type { Device } from "./device";
import { flushEngineSyncControl } from "./engineDeviceHost";
import { PREPARING_ERROR, PREPARING_WAIT_MS } from "./preparingServer";

interface DocumentRef {
  readonly documentId: string;
  /** Every container the document is linked into, any of which may grant. */
  readonly containerIds: readonly string[];
}

/** What `device` has changed about a note or folder and not sent yet. */
export async function unsentChanges(
  device: Device,
  objectId: string,
): Promise<readonly PendingWriteQueueItem[]> {
  const pending = await device.sdk.containerContents
    .documentQueries()
    .listPendingWrites();
  return pending.filter(
    ({ localId, remoteId }) => localId === objectId || remoteId === objectId,
  );
}

/** Whether `device` holds an edit of the note that the server does not have. */
export async function hasUnsentEdit(
  device: Device,
  documentId: string,
): Promise<boolean> {
  return (await unsentChanges(device, documentId)).length > 0;
}

/** Opens the note as the device has it, without asking the server first. */
export async function openAsHeld(
  device: Device,
  document: { readonly containerId?: string; readonly documentId: string },
): Promise<DocumentStore> {
  const { containerId, documentId } = document;
  const localId =
    await device.sdk.documents.findLocalIdByDocumentId(documentId);
  if (!localId) throw device.failure("does not list the note");
  const store = device.sdk.documents.open(
    { ...(containerId ? { containerId } : {}), documentId, localId },
    { remoteSyncMode: "on-demand" },
  );
  await store.ensureInitialized();
  return store;
}

/** The note as `device` holds it, without asking the server, or null. */
export async function openLocalCopy(
  device: Device,
  documentId: string,
): Promise<DocumentStore | null> {
  const localId =
    await device.sdk.documents.findLocalIdByDocumentId(documentId);
  if (!localId) return null;
  const store = device.sdk.documents.open(
    { documentId, localId },
    { createIfMissing: false, remoteSyncMode: "on-demand" },
  );
  return (await store.ensureInitialized()) ? store : null;
}

/** The text `device` holds for the note, without asking the server for it. */
export async function localDocumentText(
  device: Device,
  documentId: string,
): Promise<string | null> {
  const store = await openLocalCopy(device, documentId);
  return store?.getSnapshot().text ?? null;
}

async function discover(
  device: Device,
  document: DocumentRef,
): Promise<{ containerId: string; localId: string } | null> {
  const tree = await device.tree();
  await tree.refresh().catch(() => false);
  await device.idle().catch(() => undefined);
  await tree.refreshLocalContainers().catch(() => undefined);
  // Start from folders this device discovered, never a folder id supplied by
  // the reference model. Otherwise a broken shared tree can pass cold reads.
  for (const { id: containerId } of tree.getSnapshot().nodes) {
    if (!document.containerIds.includes(containerId)) continue;
    const discovered = await device.sdk.containerContents
      .discoverContainerDocuments(containerId)
      .catch(() => null);
    const summary = discovered?.find(
      (candidate) => candidate.documentId === document.documentId,
    );
    if (summary) return { containerId, localId: summary.id };
    // Background reconciliation may have persisted the document and advanced
    // the lane watermark while `tree.refresh()` was running, leaving the delta
    // listing above empty.
    const persistedLocalId = await device.sdk.documents.findLocalIdByDocumentId(
      document.documentId,
    );
    if (persistedLocalId) return { containerId, localId: persistedLocalId };
  }
  return null;
}

/**
 * Opens `document` on `device` the way a host would: the copy already held
 * locally, or else the one discovery finds through a linked container.
 * Returns null when the device has never seen the document and cannot
 * discover it.
 */
export async function readDocument(
  device: Device,
  document: DocumentRef,
): Promise<DocumentStore | null> {
  await flushEngineSyncControl(device.engine);
  const localId = await device.sdk.documents.findLocalIdByDocumentId(
    document.documentId,
  );
  const held = localId
    ? (await device.sdk.documents.list())?.rows.find(
        (row) => row.id === localId,
      )
    : undefined;
  const found = localId
    ? {
        containerId: held?.containerId ?? null,
        localId,
      }
    : await discover(device, document);
  if (!found) return null;
  const store = device.sdk.documents.open(
    {
      containerId: found.containerId,
      documentId: document.documentId,
      localId: found.localId,
    },
    { remoteSyncMode: "on-demand" },
  );
  await store.ensureInitialized();
  await store
    .requestRemoteSyncAndWait(new AbortController().signal)
    .catch(() => false);
  return store;
}

/** How often a read may be answered 202 before it counts as it is. */
const MAX_PREPARING_PULLS = 20;

/**
 * Whether a read that began after `sent` requests met a server that was still
 * preparing. A read may also join a pull that was on its way before, so the
 * state the engine reports for the document counts too.
 */
async function metPreparingServer(
  device: Device,
  { documentId }: DocumentRef,
  sent: number,
): Promise<boolean> {
  const requests = device.transport.history.slice(sent);
  if (requests.some(({ status }) => status === 202)) return true;
  const reply = await device.engine.dispatch({ method: "syncStatus" });
  if (reply.kind !== "syncStatus") return false;
  const failure = reply.status.lastLaneErrors?.[`doc:${documentId}`];
  return failure?.includes(PREPARING_ERROR) ?? false;
}

/**
 * Reads `document`, and again while the server answers the device with 202:
 * it is rebuilding policy history and has nothing to serve yet, so a client
 * comes back. Any other answer is final, whatever text it leaves, and so is the
 * last of a limited number of pulls.
 */
export async function readPreparedDocument(
  device: Device,
  document: DocumentRef,
): Promise<DocumentStore | null> {
  for (let pull = 1; ; pull += 1) {
    const sent = device.transport.history.length;
    const store = await readDocument(device, document);
    if (pull === MAX_PREPARING_PULLS) return store;
    if (!(await metPreparingServer(device, document, sent))) return store;
    await Bun.sleep(PREPARING_WAIT_MS);
  }
}

/** The text that `readPreparedDocument` leaves, or null if it has none. */
export async function readPreparedText(
  device: Device,
  document: DocumentRef,
): Promise<string | null> {
  const store = await readPreparedDocument(device, document);
  return store?.getSnapshot().text ?? null;
}

/** The text `device` ends up with after one pull, or null if it has none. */
export async function readText(
  device: Device,
  document: DocumentRef,
): Promise<string | null> {
  const store = await readDocument(device, document);
  return store?.getSnapshot().text ?? null;
}

/**
 * Refreshes `device`'s container tree, waits for metadata sync to settle, and
 * reads the latest SQLite-projected name of `folderId`.
 */
export async function readFolderName(
  device: Device,
  folderId: string,
): Promise<string | undefined> {
  const tree = await device.tree();
  await tree.refresh();
  await device.idle();
  await tree.refreshLocalContainers();
  return tree.getSnapshot().nodes.find((node) => node.id === folderId)?.name;
}
