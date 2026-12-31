import { afterEach, expect } from "bun:test";
import type { Device } from "../../harness/device";
import { readText } from "../../harness/documentReads";
import { until } from "../../harness/until";
import {
  type Folder,
  heldSummary,
  type SharedDocument,
  type User,
  World,
} from "../../harness/world";
import { createTrash } from "../creates/createRetryAfterPeerChange.testUtils";

const DOCUMENT_LISTINGS = "/containers/documents/query";
export const FOLDER_LISTINGS = "/containers/parent-lanes/query";
const DOCUMENT_HEADS = "/documents/writer-projections/query";

export interface TrashWorld {
  readonly alice: User;
  readonly home: Folder;
  readonly laptop: Device;
  readonly trash: Folder;
  readonly world: World;
}

/** Alice's laptop, with a Home folder and a Trash. */
export async function createTrashWorld(world: World): Promise<TrashWorld> {
  const alice = await world.register("alice");
  const [laptop] = alice.devices;
  if (!laptop) throw new Error("Expected Alice's laptop");
  const home = await world.createFolder(alice, world.root(alice), "Home");
  const trash = await createTrash(world, alice, laptop);
  return { alice, home, laptop, trash, world };
}

/** Sets up a world per test of a file and disposes of it, even if the setup fails. */
export function trashWorlds(): () => Promise<TrashWorld> {
  let world: World | null = null;
  afterEach(() => {
    world?.dispose();
    world = null;
  });
  return async () => {
    world = await World.create();
    return createTrashWorld(world);
  };
}

/** A folder that Bob administers through a group, and his first device. */
export async function shareThroughGroup({ alice, world }: TrashWorld) {
  const bob = await world.register("bob");
  const [device] = bob.devices;
  if (!device) throw new Error("Expected Bob's device");
  await world.addToOrganization(alice, bob);
  const group = await world.createGroup(alice, "Admins of Shared");
  await world.addToGroup(alice, group, bob);
  const shared = await world.createFolder(alice, world.root(alice), "Shared");
  const folder = await world.createFolder(alice, shared, "Folder");
  await world.shareWithGroup(alice, shared, group, "admin");
  return { bob, device, folder, group };
}

/** A second device that has read `documents`. */
export async function openPhone(
  { alice, trash, world }: TrashWorld,
  documents: readonly SharedDocument[],
): Promise<Device> {
  const phone = await world.newDevice(alice);
  await phone.holdFolder(trash.id);
  for (const document of documents) {
    expect(await readText(phone, world.documentRef(document))).not.toBeNull();
  }
  await phone.idle();
  return phone;
}

interface DocumentListings {
  readonly results: {
    readonly laneId: string;
    readonly page?: {
      items: { readonly id: string; readonly updatedAt: string }[];
      nextWatermark: unknown;
    };
  }[];
}

function isDocumentListings(body: unknown): body is DocumentListings {
  return (
    typeof body === "object" &&
    body !== null &&
    "results" in body &&
    Array.isArray(body.results)
  );
}

/**
 * Lists `document` to `device` in the folder `to` instead of `from`. Returns how
 * often it did so.
 */
export function listDocumentIn(
  device: Device,
  { documentId }: SharedDocument,
  from: Folder,
  to: Folder,
): () => number {
  return listMatchingDocumentIn(device, (id) => id === documentId, from, to);
}

/** The same for the first document that matches, so also for one not made yet. */
export function listMatchingDocumentIn(
  device: Device,
  matches: (documentId: string) => boolean,
  from: Folder,
  to: Folder,
): () => number {
  let listed: { id: string; updatedAt: string } | undefined;
  let lies = 0;
  device.transport.rewriteResponses(
    ({ path }) => path === DOCUMENT_LISTINGS,
    (body) => {
      if (!isDocumentListings(body)) throw device.failure("got no listings");
      const { results } = body;
      for (const { laneId, page } of results) {
        if (!page || laneId !== `docs:${from.id}`) continue;
        const item = page.items.find(({ id }) => matches(id));
        if (item) listed = { ...item, ...{ linkedContainerIds: [to.id] } };
        page.items = [];
      }
      for (const { laneId, page } of results) {
        if (!page || !listed || laneId !== `docs:${to.id}`) continue;
        page.items = [listed];
        page.nextWatermark = { id: "x", updatedAt: listed.updatedAt };
        lies += 1;
      }
      return body;
    },
  );
  return () => lies;
}

/** Keeps `device` from learning of any move until the returned call. */
export function withholdMoves(device: Device): () => void {
  let withheld = true;
  device.transport.overrideResponses(
    ({ path }) =>
      withheld &&
      (path === DOCUMENT_LISTINGS ||
        path === FOLDER_LISTINGS ||
        path.endsWith("/sync")),
    () => new Response("Unavailable", { status: 503 }),
  );
  return () => {
    withheld = false;
  };
}

/**
 * Lets `device`'s server replay a document head it served before. Every answer
 * carries all the evidence it cites, so only its age can give a replay away.
 */
export function recordHeads(device: Device) {
  const served: ServedHeads[] = [];
  let replayed: { head: ServedHeads; documentId: string } | null = null;
  device.transport.rewriteRequests(
    ({ path }) => path === DOCUMENT_HEADS,
    (body) => ({ ...Object(body), knownCitations: undefined }),
  );
  device.transport.rewriteResponses(
    ({ path }) => path === DOCUMENT_HEADS,
    (answer) => {
      if (!isServedHeads(answer)) throw device.failure("got no heads");
      if (!replayed) {
        served.push(answer);
        return answer;
      }
      const { documentId, head } = replayed;
      const old = head.results.find((item) => item.documentId === documentId);
      return {
        ...answer,
        bundles: { ...answer.bundles, ...head.bundles },
        results: answer.results.map((item) =>
          item.documentId === documentId ? old : item,
        ),
      };
    },
  );
  return {
    replay({ documentId }: SharedDocument) {
      const head = served.find(({ results }) =>
        results.some((item) => item.documentId === documentId),
      );
      if (!head) throw device.failure("has read no head to replay");
      replayed = { documentId, head };
    },
  };
}

function isServedHeads(body: unknown): body is ServedHeads {
  return (
    typeof body === "object" &&
    body !== null &&
    "bundles" in body &&
    "results" in body &&
    Array.isArray(body.results)
  );
}

interface ServedHeads {
  readonly bundles: Readonly<Record<string, unknown>>;
  readonly results: readonly { readonly documentId: string }[];
}

/** The changes that `act` made `device` ask the API for, and its result. */
export async function requestsOf<T>(device: Device, act: () => Promise<T>) {
  const before = device.transport.history.length;
  const result = await act();
  const requests = device.transport.history
    .slice(before)
    .filter(
      ({ path }) =>
        path !== DOCUMENT_LISTINGS &&
        path !== FOLDER_LISTINGS &&
        !path.endsWith("/sync"),
    )
    .map(({ method, path, status }) => `${method} ${path} ${status}`);
  return { requests, result };
}

export const HEAD_READ = `POST ${DOCUMENT_HEADS} 200`;
export const purged = ({ documentId }: SharedDocument) =>
  `POST /documents/${documentId}/purge 200`;
export const refused = ({ documentId }: SharedDocument) =>
  `POST /documents/${documentId}/purge 409`;

export async function shownFolder(
  device: Device,
  document: SharedDocument,
): Promise<string | null> {
  return (await heldSummary(device, document)).containerId;
}

export async function expectGone(device: Device, document: SharedDocument) {
  const ref = { containerIds: [], documentId: document.documentId };
  await until(async () => {
    await readText(device, ref);
    return (
      (await device.sdk.documents.findLocalIdByDocumentId(
        document.documentId,
      )) === null
    );
  }, `${device.label} to drop the purged document`);
}
