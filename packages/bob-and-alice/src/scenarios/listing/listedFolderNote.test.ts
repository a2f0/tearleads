import { afterEach, expect, test } from "bun:test";
import type { Device } from "../../harness/device";
import { readDocument, readFolderName } from "../../harness/documentReads";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { until } from "../../harness/until";
import { World } from "../../harness/world";
import { aliceWithBob, editListedFolders } from "./listedFolder.testUtils";

keepPersistentDeviceBacking(
  "restarts an offline device and relays/inspects queued document updates via SQL",
);

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const DOCUMENTS_PATH = "/documents/writer-projections/query";
const CONTAINERS_PATH = "/containers/writer-projections/query";

// One Loro update by peer 424242 that sets `name` to "Named by Bob" in the
// map `container`, which is where a folder's metadata document has its name.
const NAMED_BY_BOB = {
  origin: "local",
  partialEndVersionVector: "AbLyGQI=",
  partialStartVersionVector: "AA==",
  updateData:
    "bG9ybwAAAAAAAAAAAAAAALgV6nQABFMAAQABARABMnkGAAAAAAABAQAAAAAABQEAAAEABgEEAQAAAg8EbmFtZQljb250YWluZXIADgEEAgEAAgEAAgELAgEBAA4FDE5hbWVkIGJ5IEJvYg==",
};

type Bundles = Record<string, unknown>;

interface NoteProjection {
  readonly bundles: Bundles;
  readonly metadataDocument: Record<string, unknown>;
}

/** The note's honest projection, in the shape of a metadata document. */
function watchProjection(device: Device, documentId: string) {
  const bundles: Bundles = {};
  let projection: Record<string, unknown> | null = null;
  device.transport.rewriteResponses(
    ({ path }) => path === DOCUMENTS_PATH || path === CONTAINERS_PATH,
    (body) => {
      const response = body as {
        bundles?: Bundles;
        results?: { documentId?: string; projection?: object }[];
      };
      Object.assign(bundles, response.bundles);
      for (const result of response.results ?? []) {
        if (result.documentId === documentId && result.projection) {
          projection = { ...result.projection };
        }
      }
      return body;
    },
  );
  return (): NoteProjection => {
    if (!projection) throw device.failure("the note's projection is missing");
    const {
      authorizingContainerPaths: _paths,
      linkedContainerPublicPaths: _publicPaths,
      organizationId: _organizationId,
      ...metadataDocument
    } = projection;
    return { bundles, metadataDocument };
  };
}

/** Serves `note` as the metadata document of `folderId` while `isLying` holds. */
function serveNoteAsMetadata(
  device: Device,
  folderId: string,
  note: NoteProjection,
  isLying: () => boolean,
): () => number {
  let served = 0;
  device.transport.rewriteResponses(
    ({ path }) => isLying() && path === CONTAINERS_PATH,
    (body) => {
      const response = body as {
        bundles?: Bundles;
        omittedBundles?: string[];
        results?: { containerId: string; metadataDocument?: object }[];
      };
      const target = response.results?.find(
        (result) => result.containerId === folderId && result.metadataDocument,
      );
      if (!target) return body;
      target.metadataDocument = note.metadataDocument;
      const cited = JSON.stringify(note.metadataDocument);
      const missing = Object.entries(note.bundles).filter(
        ([hash]) =>
          cited.includes(hash) && !response.omittedBundles?.includes(hash),
      );
      served += 1;
      return {
        ...response,
        bundles: { ...Object.fromEntries(missing), ...response.bundles },
      };
    },
  );
  return () => served;
}

// Bob may write in Alice's folder. With a modified client he writes a note
// there whose content has a folder name in it. The server then names that note
// as the folder's metadata document. The signed folder head names another one,
// so the note never names the folder, and the folder's own name arrives once
// the server answers honestly, with no new listing.
test("a note in a folder never names the folder", async () => {
  world = await World.create();
  const { alice, bob, bobDevice } = await aliceWithBob(world);
  const folder = await world.createFolder(alice, world.root(alice), "Plans");
  await world.shareWithUser(alice, folder, bob);
  await bobDevice.holdFolder(folder.id);

  const note = await world.createDocument(bob, folder, "hello");
  const ref = world.documentRef(note);
  bobDevice.setOnline(false);
  const modified = await world.restartDevice(bob, bobDevice, false);
  await modified.relayQueuedUpdate(note.documentId, NAMED_BY_BOB);
  modified.setOnline(true);
  await readDocument(modified, ref);
  await modified.idle();
  expect(await modified.queuedDocumentUpdates(note.documentId)).toEqual([]);

  const [scout, projectionOf] = await world.newPreparedDevice(alice, (device) =>
    watchProjection(device, note.documentId),
  );
  const read = await readDocument(scout, ref);
  expect(read?.getSnapshot().text).toBe("hello");
  await scout.idle();

  let isLying = true;
  const [second, { edited, served }] = await world.newPreparedDevice(
    alice,
    (device) => ({
      edited: editListedFolders(device, (listed) => {
        if (!isLying || listed.id !== folder.id) return false;
        listed.metadataDocumentId = note.documentId;
        return true;
      }),
      served: serveNoteAsMetadata(
        device,
        folder.id,
        projectionOf(),
        () => isLying,
      ),
    }),
  );
  await second.holdFolder(folder.id);
  const name = await readFolderName(second, folder.id);
  expect(edited()).toBeGreaterThan(0);
  expect(served()).toBeGreaterThan(0);
  expect(name).not.toBe("Named by Bob");

  isLying = false;
  const isNamed = async () =>
    (await readFolderName(second, folder.id)) === "Plans";
  await until(isNamed, "the folder's signed name", 60_000);
  expectNoSecurityIncidents(world);
}, 240_000);
