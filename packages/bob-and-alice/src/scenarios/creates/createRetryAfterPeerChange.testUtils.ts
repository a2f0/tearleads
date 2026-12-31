import { expect } from "bun:test";
import type { DocumentStore } from "@tearleads/client-sdk";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import type { Device } from "../../harness/device";
import { readDocument } from "../../harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../../harness/expectations";
import type { ObservedRequest } from "../../harness/transport";
import { until } from "../../harness/until";
import {
  type Folder,
  heldSummary,
  type SharedDocument,
  type User,
  type World,
} from "../../harness/world";

const BORN = "born before the response was lost";
const QUEUED = "edited while the create still looked unsent";

function isDocumentCreate(request: ObservedRequest): boolean {
  return request.method === "POST" && request.path === "/documents";
}

/** Whether a create request carries its first update as a seed. */
function hasSeed(requestBody: unknown): boolean {
  return (
    typeof requestBody === "object" &&
    requestBody !== null &&
    "initialSync" in requestBody
  );
}

function createdDocumentId(responseBody: unknown): string {
  if (
    typeof responseBody !== "object" ||
    responseBody === null ||
    !("id" in responseBody) ||
    typeof responseBody.id !== "string"
  ) {
    throw new Error("Expected a document create response");
  }
  return responseBody.id;
}

export interface LostCreate {
  readonly device: Device;
  readonly document: SharedDocument;
  readonly localId: string;
  /** The edit queued behind the create, or null when its seed is all it has. */
  readonly queuedEdit: string | null;
  /** Ends the outage that swallowed the create's response. */
  readonly reconnect: () => void;
  readonly store: DocumentStore;
}

/**
 * `device` of `actor` creates a document in `folder`. The API commits the
 * create and the device never sees the response: its connection is down from
 * then on, so it holds a create it still believes is unsent, and it queues
 * an edit behind it. With `seedOnly` the document is born with its text, so
 * the create commits that text as its seed, and nothing else is queued: the
 * retry then has no new update to send.
 */
export async function loseCommittedCreate(
  world: World,
  actor: User,
  folder: Folder,
  seedOnly = false,
  device = actor.devices[0],
): Promise<LostCreate> {
  if (!device) throw new Error(`${actor.name} has no device`);
  const lost = device.transport.hold("after-response", isDocumentCreate);
  // The connection that drops the response stays down, so no retry reaches
  // the API before the scenario's peer acts.
  let down = false;
  device.transport.overrideResponses(
    () => down,
    () => new Response("Network is down", { status: 503 }),
  );
  const localId = crypto.randomUUID();
  const store = device.sdk.documents.open({
    containerId: folder.id,
    localId,
    ...(seedOnly ? { initialText: BORN } : {}),
  });
  if (seedOnly) {
    await store.ensureInitialized();
    store.requestSync();
  } else {
    await store.setText(BORN);
  }
  const committed = await lost.wait();
  expect(committed.status).toBe(200);
  // Whether a typed first edit rides the create as its seed depends on how
  // many rows are queued when the create starts; a born text always does.
  if (seedOnly) expect(hasSeed(committed.body)).toBe(true);
  const documentId = createdDocumentId(committed.responseBody);
  down = true;
  device.setOnline(false);
  // Hosts propagate connectivity changes into already-open stores.
  store.updateRuntime(device.sdk.documents.workflowRuntime(folder.id));
  lost.drop();
  await until(() => !store.getSnapshot().syncing, "offline create stops");
  await device.idle();
  expect(store.getSnapshot().documentId).toBeNull();
  world.model.addDocument(documentId, folder.id, BORN);
  if (!seedOnly) {
    await store.setText(QUEUED);
    await device.idle();
  }
  return {
    device,
    document: { containerId: folder.id, documentId },
    localId,
    queuedEdit: seedOnly ? null : QUEUED,
    reconnect: () => {
      down = false;
    },
    store,
  };
}

/**
 * Alice with two folders. Her first device creates a document in Drafts and
 * loses the committed response.
 */
export async function lostCreateInDrafts(world: World, seedOnly = false) {
  const alice = await world.register("alice", { persistent: true });
  const root = world.root(alice);
  const drafts = await world.createFolder(alice, root, "Drafts");
  const archive = await world.createFolder(alice, root, "Archive");
  const lost = await loseCommittedCreate(world, alice, drafts, seedOnly);
  return { alice, archive, drafts, lost };
}

/** `device` pulls `document` and `folders`, as it must before acting on them. */
export async function holdDocument(
  world: World,
  device: Device,
  document: SharedDocument,
  folders: readonly Folder[],
): Promise<void> {
  const linked = world.model.documentContainers(document.documentId);
  for (const id of [...linked, ...folders.map((folder) => folder.id)]) {
    await device.holdFolder(id);
  }
  const store = await readDocument(device, world.documentRef(document));
  if (!store) throw device.failure("cannot discover the document");
}

/** `owner`'s device creates the Trash of its organization. */
export async function createTrash(
  world: World,
  owner: User,
  device: Device,
): Promise<Folder> {
  const created = await (await device.tree()).ensureSystemContainer(
    deriveOrganizationTrashSystemSlot(device.organizationId),
    "Trash",
  );
  if (!created) throw device.failure("could not create Trash");
  await device.idle();
  const parentId = world.root(owner).id;
  expect(created.parentId).toBe(parentId);
  world.model.addContainer({ containerId: created.id, parentId });
  return { id: created.id, name: "Trash" };
}

async function requireNothingPending(
  device: Device,
  document: SharedDocument,
): Promise<void> {
  await device.idle();
  const pending = await device.sdk.containerContents
    .documentQueries()
    .listPendingWrites();
  expect(
    pending.filter((item) => item.remoteId === document.documentId),
  ).toEqual([]);
}

/** Queues a local move of `document` out of `sourceContainerId` into `targetContainerId`. */
export async function queueDocumentMove(
  device: Device,
  document: SharedDocument,
  sourceContainerId: string,
  targetContainerId: string,
  options?: { readonly replaceLinkedContainers?: boolean },
): Promise<void> {
  const moved = await device.sdk.containerContents
    .documentLinks()
    .moveDocumentToContainer({
      expandNode: () => undefined,
      mergeDocumentSummary: () => undefined,
      note: await heldSummary(device, document),
      ...(options?.replaceLinkedContainers
        ? { replaceLinkedContainers: true }
        : {}),
      setLinkedContainerIdsForDocument: () => undefined,
      sourceContainerId,
      targetContainerId,
    });
  if (!moved.note) {
    throw device.failure(`could not move into ${targetContainerId}`);
  }
}

/** `device` moves `document` out of `from` and into `to`. */
export async function moveDocument(
  world: World,
  device: Device,
  document: SharedDocument,
  from: Folder,
  to: Folder,
): Promise<void> {
  await holdDocument(world, device, document, [to]);
  await queueDocumentMove(device, document, from.id, to.id, {
    replaceLinkedContainers: true,
  });
  await requireNothingPending(device, document);
  world.model.linkDocument(document.documentId, to.id);
  world.model.unlinkDocument(document.documentId, from.id);
  expect(await committedLinks(device, document)).toEqual([to.id]);
}

/** The folders the API holds `document` in, read through `device`. */
export async function committedLinks(
  device: Device,
  document: SharedDocument,
): Promise<string[]> {
  const { apiClient } = device.sdk.containerContents.workflowRuntime();
  apiClient.evictDocumentWriterProjection(document.documentId);
  const projection = await apiClient.getDocumentWriterProjection(
    document.documentId,
  );
  if (!projection) throw device.failure("no document writer projection");
  return projection.contentKeyBundle.targets
    .map((target) => target.containerId)
    .sort();
}

/** Lists `folders` on `device`, as its host's tree does in the background. */
async function discoverFolders(
  device: Device,
  folders: readonly Folder[],
): Promise<void> {
  for (const folder of folders) {
    await device.holdFolder(folder.id);
    await device.sdk.containerContents.discoverContainerDocuments(folder.id);
  }
}

/** What `device` was served for `folder` after its first `since` requests. */
function servedListings(
  device: Device,
  folder: Folder,
  since: number,
): string[] {
  return device.transport.history
    .slice(since)
    .filter(
      ({ body, method, path, responseBody, status }) =>
        method === "POST" &&
        path === "/containers/documents/query" &&
        status === 200 &&
        responseBody !== undefined &&
        JSON.stringify(body ?? null).includes(folder.id),
    )
    .map(({ responseBody }) => JSON.stringify(responseBody ?? null));
}

/**
 * Has `device` list `folders` while its create is held at the network, by its
 * reconciler or else by its tree. Returns once it was served what it needs to
 * see the committed `document`: its first `since` requests are from before the
 * restart. The tree's own promises settle only after the create is released,
 * since they wait for the sync to go quiet.
 */
async function listWhileHeld(
  device: Device,
  folders: readonly Folder[],
  document: SharedDocument,
  since: number,
  backgroundListing: boolean,
): Promise<{ readonly settled: Promise<unknown> }> {
  let settled: Promise<unknown> = Promise.resolve();
  if (backgroundListing) {
    await device.openDeviceFirst();
  } else {
    for (const folder of folders) await device.holdFolder(folder.id);
    settled = Promise.all(
      folders.map((folder) =>
        device.sdk.containerContents.discoverContainerDocuments(folder.id),
      ),
    );
  }
  await until(() => {
    const listings = folders.map((folder) =>
      servedListings(device, folder, since),
    );
    return (
      (backgroundListing || listings.every((served) => served.length > 0)) &&
      listings.flat().some((served) => served.includes(document.documentId))
    );
  }, "a listing of the committed document");
  // Time for the served listing to be applied and its candidate staged.
  // A listing applied after the adoption places the document as for any
  // held one, so a slow apply weakens this scenario without failing it.
  await Bun.sleep(500);
  return { settled };
}

export interface RetriedCreate {
  readonly device: Device;
  readonly store: DocumentStore;
}

/**
 * The device that lost the create response comes back after a restart, as an
 * app that was killed does, and its host opens the document it still lists,
 * which retries the create. With `discoverFirst`, its tree lists those folders
 * while the retry is still held at the network, so discovery sees the
 * committed document before the device knows it is its own. With
 * `backgroundListing`, a device-first host's reconciler does that listing,
 * and nothing lists for it afterwards.
 */
export async function retryLostCreate(
  world: World,
  actor: User,
  lost: LostCreate,
  discoverFirst?: readonly Folder[],
  backgroundListing = false,
): Promise<RetriedCreate> {
  lost.reconnect();
  const since = lost.device.transport.history.length;
  const device = await world.restartDevice(actor, lost.device);
  const retry = discoverFirst
    ? device.transport.hold("before-request", isDocumentCreate)
    : null;
  const held = (await device.sdk.documents.list())?.rows.find(
    (row) => row.id === lost.localId,
  );
  if (!held) throw device.failure("lost its unsent document");
  const store = device.sdk.documents.open(
    { containerId: held.containerId, localId: lost.localId },
    { remoteSyncMode: "on-demand" },
  );
  const synced = store
    .requestRemoteSyncAndWait(new AbortController().signal)
    .catch(() => false);
  if (retry && discoverFirst) {
    await retry.wait();
    const listing = await listWhileHeld(
      device,
      discoverFirst,
      lost.document,
      since,
      backgroundListing,
    );
    retry.release();
    await listing.settled;
  }
  await synced;
  await device.idle();
  return { device, store };
}

/** What `device` still holds queued for the lost create's document. */
export async function queuedWrites(device: Device, lost: LostCreate) {
  const pending = await device.sdk.containerContents
    .documentQueries()
    .listPendingWrites();
  return pending
    .filter((item) => item.localId === lost.localId)
    .map(({ category, primaryRefusalCode, status }) => ({
      category,
      primaryRefusalCode,
      status,
    }));
}

/**
 * The retried create settled: no failed sync lane, nothing of the document
 * left queued, and the local record bound to the document the API holds.
 */
async function expectCreateSettled(
  device: Device,
  lost: LostCreate,
): Promise<void> {
  expect({
    failedLanes: device.failedLanes(),
    queued: await queuedWrites(device, lost),
  }).toEqual({ failedLanes: [], queued: [] });
  expect(
    await device.sdk.documents.findLocalIdByDocumentId(
      lost.document.documentId,
    ),
  ).toBe(lost.localId);
}

/**
 * The retried create settled on `retried`, its queued edit reached the API,
 * every install of every user reads what the model allows, a fresh install of
 * the author included, and once `retried` lists `folders` it places the
 * document exactly where the API holds it. With `backgroundListing` the
 * device's own reconciler must place it: the scenario lists nothing for it.
 */
export async function expectRetryConverged(
  world: World,
  author: User,
  lost: LostCreate,
  retried: Device,
  folders: readonly Folder[],
  backgroundListing = false,
): Promise<void> {
  const { documentId } = lost.document;
  const folderIds = folders.map((folder) => folder.id).sort();
  await expectCreateSettled(retried, lost);
  if (lost.queuedEdit !== null) {
    expect(world.model.edit(documentId, author.userId, lost.queuedEdit)).toBe(
      true,
    );
  }
  const fresh = await world.newDevice(author);
  expect(await committedLinks(fresh, lost.document)).toEqual(folderIds);
  const localLinks = async () => {
    const linked = await retried.sdk.containerContents
      .documentQueries()
      .listLinkedContainerIdsByDocumentIds([documentId]);
    return [...(linked.get(documentId) ?? [])].sort();
  };
  if (backgroundListing) {
    await until(
      async () => (await localLinks()).join() === folderIds.join(),
      "the reconciler to place the adopted document",
    );
  }
  await expectAccess(world, lost.document);
  if (!backgroundListing) {
    // The folder the create targeted is listed too: its lane reports the move.
    await discoverFolders(retried, [
      { id: lost.document.containerId, name: "Birth folder" },
      ...folders,
    ]);
  }
  await retried.idle();
  expect(await localLinks()).toEqual(folderIds);
  const placed = (await retried.sdk.documents.list())?.rows.find(
    (row) => row.id === lost.localId,
  );
  const placedIn = placed?.containerId ?? null;
  expect(placedIn !== null && folderIds.includes(placedIn)).toBe(true);
  await expectCreateSettled(retried, lost);
  expectNoSecurityIncidents(world);
}
