import { afterEach, expect, test } from "bun:test";
import { readDocument } from "../harness/documentReads";
import { expectNoSecurityIncidents } from "../harness/expectations";
import { World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

async function pendingWriteFor(
  device: Awaited<ReturnType<World["newDevice"]>>,
  localId: string,
) {
  const pending = await device.sdk.containerContents
    .documentQueries()
    .listPendingWrites();
  return pending
    .filter((item) => item.localId === localId)
    .map(({ category, primaryRefusalCode, status }) => ({
      category,
      primaryRefusalCode,
      status,
    }));
}

// A local document whose deterministic remote id collides with another user's
// document parks terminally with `foreign_document_create`, leaves
// `LocalIntents` healthy so sibling local documents keep syncing, does not
// re-post on subsequent container sync/crawl recovery, and is not overwritten
// when the colliding remote document is later discovered in its own folder.
test("a foreign document-id collision parks terminally, lets sibling creates sync, and stays parked across crawl and discovery", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const root = world.root(alice);
  const shared = await world.createFolder(alice, root, "Shared");
  const drafts = await world.createFolder(alice, root, "Drafts");
  await world.shareWithUser(alice, shared, bob);

  const [aliceDevice] = alice.devices;
  const [bobDevice] = bob.devices;
  if (!aliceDevice || !bobDevice) throw new Error("Expected initial devices");
  await bobDevice.holdFolder(shared.id);

  const sharedLocalId = crypto.randomUUID();
  const bobStore = bobDevice.sdk.documents.open({
    containerId: shared.id,
    initialText: "Bob's document in Shared",
    localId: sharedLocalId,
  });
  await bobStore.ensureInitialized();
  await bobStore.requestRemoteSyncAndWait(new AbortController().signal);
  await bobDevice.idle();
  const bobDocumentId = bobStore.getSnapshot().documentId;
  if (!bobDocumentId) throw bobDevice.failure("Bob's document did not sync");
  world.model.addDocument(bobDocumentId, shared.id, "Bob's document in Shared");

  // Take Alice offline and queue two local-only documents in Drafts:
  // 1) a local copy using the exact localId whose deterministic server id
  //    collides with Bob's remote document;
  // 2) a healthy sibling local copy queued right behind it.
  aliceDevice.setOnline(false);
  await aliceDevice.idle();
  const collidedStore = aliceDevice.sdk.documents.open(
    {
      containerId: drafts.id,
      initialText: "Alice's colliding local copy",
      localId: sharedLocalId,
    },
    { remoteSyncMode: "on-demand" },
  );
  await collidedStore.ensureInitialized();
  const siblingLocalId = crypto.randomUUID();
  const siblingStore = aliceDevice.sdk.documents.open(
    {
      containerId: drafts.id,
      initialText: "Alice's healthy sibling note",
      localId: siblingLocalId,
    },
    { remoteSyncMode: "on-demand" },
  );
  await siblingStore.ensureInitialized();
  await aliceDevice.idle();

  const collidedCreates = () =>
    aliceDevice.transport.history
      .filter(
        (request) =>
          request.method === "POST" &&
          request.path === "/documents" &&
          typeof request.body === "object" &&
          request.body !== null &&
          "event" in request.body &&
          typeof request.body.event === "object" &&
          request.body.event !== null &&
          "objectId" in request.body.event &&
          request.body.event.objectId === bobDocumentId,
      )
      .map(({ errorCode, status }) => ({ errorCode, status }));

  await aliceDevice.idle();
  const createsBeforeReconnect = collidedCreates().length;
  aliceDevice.setOnline(true);
  collidedStore.updateRuntime(
    aliceDevice.sdk.documents.workflowRuntime(drafts.id),
  );
  siblingStore.updateRuntime(
    aliceDevice.sdk.documents.workflowRuntime(drafts.id),
  );
  await aliceDevice.idle();

  expect(createsBeforeReconnect).toBe(0);
  expect(collidedCreates()).toEqual([
    { errorCode: "document_manifest_already_exists", status: 409 },
  ]);
  expect(collidedStore.getSnapshot().documentId).toBeNull();
  expect(aliceDevice.failedLanes()).toEqual([]);
  expect(await pendingWriteFor(aliceDevice, sharedLocalId)).toEqual([
    {
      category: "sync-problem",
      primaryRefusalCode: "foreign_document_create",
      status: "error",
    },
  ]);

  const siblingDocumentId = siblingStore.getSnapshot().documentId;
  expect(siblingDocumentId).not.toBeNull();
  if (!siblingDocumentId) throw aliceDevice.failure("Sibling create stalled");
  expect(await pendingWriteFor(aliceDevice, siblingLocalId)).toEqual([]);

  const freshAlice = await world.newDevice(alice);
  await freshAlice.holdFolder(drafts.id);
  const syncedSibling = await readDocument(freshAlice, {
    containerIds: [drafts.id],
    documentId: siblingDocumentId,
  });
  expect(syncedSibling?.getSnapshot().text).toBe(
    "Alice's healthy sibling note",
  );

  // Re-running sync / crawl recovery on Drafts must NOT re-post or unpark
  // the foreign-collided local document.
  await collidedStore
    .requestRemoteSyncAndWait(new AbortController().signal)
    .catch(() => false);
  await aliceDevice.idle();
  expect(collidedCreates()).toEqual([
    { errorCode: "document_manifest_already_exists", status: 409 },
  ]);
  expect(collidedStore.getSnapshot().documentId).toBeNull();
  expect(await pendingWriteFor(aliceDevice, sharedLocalId)).toEqual([
    {
      category: "sync-problem",
      primaryRefusalCode: "foreign_document_create",
      status: "error",
    },
  ]);

  // Listing Shared discovers Bob's real document without adopting or
  // overwriting Alice's parked colliding local copy.
  await aliceDevice.holdFolder(shared.id);
  await aliceDevice.idle();
  const bobDiscovered = await readDocument(aliceDevice, {
    containerIds: [shared.id],
    documentId: bobDocumentId,
  });
  expect(bobDiscovered?.getSnapshot().text).toBe("Bob's document in Shared");
  expect(collidedStore.getSnapshot().documentId).toBeNull();
  expect(await pendingWriteFor(aliceDevice, sharedLocalId)).toEqual([
    {
      category: "sync-problem",
      primaryRefusalCode: "foreign_document_create",
      status: "error",
    },
  ]);
  expect(aliceDevice.failedLanes()).toEqual([]);
  expectNoSecurityIncidents(world);
}, 240_000);
