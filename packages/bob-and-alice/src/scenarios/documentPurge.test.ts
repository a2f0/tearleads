import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import { readDocument, readText } from "../harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import { until } from "../harness/until";
import { type SharedDocument, World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

async function heldSummary(device: Device, document: SharedDocument) {
  const localId = await device.sdk.documents.findLocalIdByDocumentId(
    document.documentId,
  );
  const note = (await device.sdk.documents.list())?.rows.find(
    (row) => row.id === localId,
  );
  if (!note) throw device.failure("does not hold the document");
  return note;
}

async function hasPendingWrite(
  device: Device,
  documentId: string,
): Promise<boolean> {
  const pending = await device.sdk.containerContents
    .documentQueries()
    .listPendingWrites();
  return pending.some((item) => item.remoteId === documentId);
}

// Remote deletion requires a verified signed purge proof: when Alice purges
// shared documents, Bob's sync sees coded `404 document_not_found`, fetches
// and verifies `GET /documents/:id/purge`, and settles each copy according to
// local unsynced work: clean synced copies tear down completely, while copies
// with unsynced offline edits detach read-only into Recovery with
// `remotely_purged` and stop syncing. A bare 404 without a purge code never
// tears down or detaches local data.
test("a signed document purge wipes clean copies and detaches dirty offline edits read-only, while a bare 404 retains local data", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  const cleanDoomed = await world.createDocument(alice, folder, "clean v1");
  const doomed = await world.createDocument(alice, folder, "doomed v1");
  const kept = await world.createDocument(alice, folder, "kept v1");
  await world.shareWithUser(alice, folder, bob);
  const aliceDevice = alice.devices[0];
  const bobDevice = bob.devices[0];
  if (!aliceDevice || !bobDevice) throw new Error("Expected original devices");

  const bobClean = await readDocument(
    bobDevice,
    world.documentRef(cleanDoomed),
  );
  const bobDoomed = await readDocument(bobDevice, world.documentRef(doomed));
  const bobKept = await readDocument(bobDevice, world.documentRef(kept));
  if (!bobClean || !bobDoomed || !bobKept) {
    throw bobDevice.failure("cannot open documents");
  }
  expect(bobClean.getSnapshot().text).toBe("clean v1");
  expect(bobDoomed.getSnapshot().text).toBe("doomed v1");
  expect(bobKept.getSnapshot().text).toBe("kept v1");

  // Bob leaves `cleanDoomed` clean and queues offline edits on `doomed` and `kept`.
  bobDevice.setOnline(false);
  bobClean.updateRuntime(bobDevice.sdk.documents.workflowRuntime(folder.id));
  bobDoomed.updateRuntime(bobDevice.sdk.documents.workflowRuntime(folder.id));
  bobKept.updateRuntime(bobDevice.sdk.documents.workflowRuntime(folder.id));
  await bobDoomed.setText("bob offline on doomed");
  await bobKept.setText("bob offline on kept");
  expect(await hasPendingWrite(bobDevice, cleanDoomed.documentId)).toBe(false);
  expect(await hasPendingWrite(bobDevice, doomed.documentId)).toBe(true);
  expect(await hasPendingWrite(bobDevice, kept.documentId)).toBe(true);

  const cleanNote = await heldSummary(aliceDevice, cleanDoomed);
  const doomedNote = await heldSummary(aliceDevice, doomed);
  expect(
    await aliceDevice.sdk.containerContents
      .documentLinks()
      .purgeDocument({ note: cleanNote }),
  ).not.toBeNull();
  const purged = await aliceDevice.sdk.containerContents
    .documentLinks()
    .purgeDocument({ note: doomedNote });
  expect(purged).not.toBeNull();
  await aliceDevice.idle();
  expect(
    await aliceDevice.sdk.documents.findLocalIdByDocumentId(
      cleanDoomed.documentId,
    ),
  ).toBeNull();
  expect(
    await aliceDevice.sdk.documents.findLocalIdByDocumentId(doomed.documentId),
  ).toBeNull();

  // Play a broken or dishonest server returning a bare 404 on `kept`.
  let injectBare404 = true;
  bobDevice.transport.overrideResponses(
    (request) =>
      request.path === `/documents/${kept.documentId}/sync` ||
      (request.path === "/documents/writer-projections/query" &&
        typeof request.body === "object" &&
        request.body !== null &&
        Array.isArray(Reflect.get(request.body, "documentIds")) &&
        Reflect.get(request.body, "documentIds").includes(kept.documentId)),
    (request) => {
      if (!injectBare404) return null;
      if (request.path === "/documents/writer-projections/query") {
        return Response.json({
          bundles: {},
          omittedBundles: [],
          policyEvidenceByOrganization: {},
          results: [
            {
              documentId: kept.documentId,
              failure: { error: "Not found", status: 404 },
            },
          ],
        });
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    },
  );

  const beforeReconnect = bobDevice.transport.history.length;
  bobDevice.setOnline(true);
  bobClean.updateRuntime(bobDevice.sdk.documents.workflowRuntime(folder.id));
  bobDoomed.updateRuntime(bobDevice.sdk.documents.workflowRuntime(folder.id));
  bobKept.updateRuntime(bobDevice.sdk.documents.workflowRuntime(folder.id));
  await bobClean
    .requestRemoteSyncAndWait(new AbortController().signal)
    .catch(() => false);
  await bobDoomed
    .requestRemoteSyncAndWait(new AbortController().signal)
    .catch(() => false);
  await bobKept
    .requestRemoteSyncAndWait(new AbortController().signal)
    .catch(() => false);
  await bobDevice.idle();

  // `cleanDoomed` had no unsynced edits and tore down completely.
  const exchanges = bobDevice.transport.history.slice(beforeReconnect);
  expect(
    exchanges.some(
      ({ method, path, status }) =>
        method === "GET" &&
        path === `/documents/${cleanDoomed.documentId}/purge` &&
        status === 200,
    ),
  ).toBe(true);
  await until(
    async () =>
      (await bobDevice.sdk.documents.findLocalIdByDocumentId(
        cleanDoomed.documentId,
      )) === null,
    "Bob's clean purged document to tear down",
  );

  // `doomed` verified its signed purge proof and detached read-only into Recovery.
  expect(
    exchanges.some(
      ({ method, path, status }) =>
        method === "GET" &&
        path === `/documents/${doomed.documentId}/purge` &&
        status === 200,
    ),
  ).toBe(true);
  const doomedLocalId = await bobDevice.sdk.documents.findLocalIdByDocumentId(
    doomed.documentId,
  );
  if (!doomedLocalId) {
    throw bobDevice.failure(
      "expected preserved local copy for dirty purged document",
    );
  }
  const bobQueries = bobDevice.sdk.containerContents.documentQueries();
  await until(
    async () =>
      (await bobQueries.loadDocumentSyncState(doomedLocalId))?.refusalCode ===
      "remotely_purged",
    "Bob's dirty purged document to settle as remotely_purged",
  );
  expect(await bobQueries.loadDocumentSyncState(doomedLocalId)).toMatchObject({
    category: "access-lost",
    refusalCode: "remotely_purged",
    status: "blocked",
  });
  expect(await bobQueries.loadDocumentSummary(doomedLocalId)).toMatchObject({
    containerId: null,
    documentId: doomed.documentId,
  });
  expect(bobDoomed.getSnapshot().canWrite).toBe(false);
  expect(bobDoomed.getSnapshot().text).toBe("bob offline on doomed");

  // `kept` received bare 404s and preserved both local content and queue.
  expect(
    exchanges.some(
      ({ path, status, errorCode }) =>
        path.includes(`/documents/${kept.documentId}/`) &&
        status === 404 &&
        errorCode === undefined,
    ),
  ).toBe(true);
  expect(
    await bobDevice.sdk.documents.findLocalIdByDocumentId(kept.documentId),
  ).not.toBeNull();
  expect(bobKept.getSnapshot().text).toBe("bob offline on kept");
  expect(await hasPendingWrite(bobDevice, kept.documentId)).toBe(true);

  // Once the server answers honestly again, Bob's queued edit on `kept` lands.
  injectBare404 = false;
  await bobKept.requestRemoteSyncAndWait(new AbortController().signal);
  await bobDevice.idle();
  expect(await hasPendingWrite(bobDevice, kept.documentId)).toBe(false);
  expect(
    world.model.edit(kept.documentId, bob.userId, "bob offline on kept"),
  ).toBe(true);
  await expectAccess(world, kept);
  expectNoSecurityIncidents(world);
}, 240_000);

// A purge POST that commits on the API before its response is lost leaves the
// local document intact until the next sync sees coded `404 document_not_found`
// and verifies the signed purge proof.
test("a lost purge response completes local teardown from the signed purge proof after restart", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const folder = await world.createFolder(alice, world.root(alice), "Private");
  const document = await world.createDocument(alice, folder, "secret to purge");
  const device = alice.devices[0];
  if (!device) throw new Error("Expected Alice's device");

  const note = await heldSummary(device, document);
  const lost = device.transport.hold(
    "after-response",
    ({ method, path }) =>
      method === "POST" && path === `/documents/${document.documentId}/purge`,
  );
  const purging = device.sdk.containerContents
    .documentLinks()
    .purgeDocument({ note });
  const committed = await lost.wait();
  expect(committed.status).toBe(200);
  lost.drop();
  expect(await purging).toBeNull();
  // Without an acknowledged proof, the local record is still retained.
  expect(
    await device.sdk.documents.findLocalIdByDocumentId(document.documentId),
  ).not.toBeNull();

  // After a restart, syncing the document fetches the signed purge proof and
  // tears down the local record cleanly.
  const restarted = await world.restartDevice(alice, device);
  const before = restarted.transport.history.length;
  await readDocument(restarted, world.documentRef(document));
  await restarted.idle();
  await until(
    async () =>
      (await restarted.sdk.documents.findLocalIdByDocumentId(
        document.documentId,
      )) === null,
    "restarted device to complete lost-response purge",
  );
  expect(
    restarted.transport.history
      .slice(before)
      .some(
        ({ method, path, status }) =>
          method === "GET" &&
          path === `/documents/${document.documentId}/purge` &&
          status === 200,
      ),
  ).toBe(true);
  expectNoSecurityIncidents(world);
}, 180_000);

// Recursively purging one folder of a multi-link document unlinks only the
// purged subtree while keeping the document alive and readable through its
// surviving link — whether the document was created in the purged folder
// (primary link) or linked into it from the surviving folder (secondary link).
for (const origin of ["purged-folder", "surviving-folder"] as const) {
  test(`purging one folder of a multi-link document preserves the surviving link (${origin})`, async () => {
    world = await World.create();
    const alice = await world.register("alice");
    const bob = await world.register("bob");
    const carol = await world.register("carol");
    await world.addToOrganization(alice, bob);
    await world.addToOrganization(alice, carol);
    const team = await world.createFolder(alice, world.root(alice), "Team");
    const handoff = await world.createFolder(
      alice,
      world.root(alice),
      "Handoff",
    );
    const document =
      origin === "purged-folder"
        ? await world.createDocument(alice, handoff, "linked v1")
        : await world.createDocument(alice, team, "linked v1");
    await world.shareWithUser(alice, team, bob);
    await world.shareWithUser(alice, handoff, carol);
    await world.linkDocument(
      alice,
      document,
      origin === "purged-folder" ? team : handoff,
    );
    await expectAccess(world, document);

    const aliceDevice = alice.devices[0];
    if (!aliceDevice) throw new Error("Expected Alice's device");
    const tree = await aliceDevice.tree();
    expect(await tree.purgeContainer(handoff.id)).toBe(true);
    await aliceDevice.idle();
    world.model.unlinkDocument(document.documentId, handoff.id);

    await world.editDocument(alice, document, "linked v2 after handoff purged");
    await world.newDevice(bob);
    await world.newDevice(carol);
    await expectAccess(world, document);

    // Carol's original device lost access through the purged folder and cannot
    // read the post-purge edit, while Bob can still write through Team.
    await world.editDocument(bob, document, "linked v3 bob through team");
    expect(await readText(aliceDevice, world.documentRef(document))).toBe(
      "linked v3 bob through team",
    );
    await expectAccess(world, document);
    expectNoSecurityIncidents(world);
  }, 240_000);
}
