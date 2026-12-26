import { afterEach, expect, test } from "bun:test";
import {
  attachAndBind,
  readAttachmentText,
} from "@tearleads/bob-and-alice/harness/attachments";
import {
  readDocument,
  readText,
} from "@tearleads/bob-and-alice/harness/documentReads";
import { expectNoSecurityIncidents } from "@tearleads/bob-and-alice/harness/expectations";
import { until } from "@tearleads/bob-and-alice/harness/until";
import { World } from "@tearleads/bob-and-alice/harness/world";
import { sharedFolder } from "../harness/sharedFolder";
import { loseEveryBlobWithRepair } from "../harness/storageLoss";
import type { Repair } from "../harness/tampering";

let world: World | null = null;
let repairBlobs: Repair | null = null;
afterEach(async () => {
  world?.dispose();
  world = null;
  if (repairBlobs) {
    const restore = repairBlobs;
    repairBlobs = null;
    await restore();
  }
});

type TestDevice = Awaited<ReturnType<World["newDevice"]>>;
type TestDocument = Awaited<ReturnType<World["createDocument"]>>;

async function documentRefusalCode(
  device: TestDevice,
  documentId: string,
): Promise<string | null | undefined> {
  const localId =
    await device.sdk.documents.findLocalIdByDocumentId(documentId);
  if (!localId) return undefined;
  const state = await device.sdk.containerContents
    .documentQueries()
    .loadDocumentSyncState(localId);
  return state?.refusalCode ?? null;
}

async function attachNotesAndVerifyPeer(
  activeWorld: World,
  writer: TestDevice,
  peer: TestDevice,
  document: TestDocument,
) {
  const store = await readDocument(writer, activeWorld.documentRef(document));
  if (!store) throw writer.failure("cannot open the document");
  await attachAndBind(
    writer,
    store,
    document.documentId,
    "notes.txt",
    "attachment bytes",
  );
  expect(
    await readAttachmentText(peer, activeWorld, document, "notes.txt"),
  ).toBe("attachment bytes");
  return store;
}

function countMissingBlobResponses(device: TestDevice): number {
  return device.transport.history.filter(
    ({ errorCode, path, status }) =>
      path.startsWith("/blobs/") &&
      path.endsWith("/bytes") &&
      status === 409 &&
      errorCode === "blob_bytes_missing",
  ).length;
}

async function expectHealedFreshInstall(
  activeWorld: World,
  fresh: TestDevice,
  document: TestDocument,
  reason: string,
) {
  expect(
    await readAttachmentText(fresh, activeWorld, document, "notes.txt", 20_000),
  ).toBe("attachment bytes");
  await until(
    async () =>
      (await documentRefusalCode(fresh, document.documentId)) === null,
    reason,
  );
}

// Closes #3625 / #3675 Gap 1: when the blob store loses encrypted bytes while
// attachment rows and bindings survive, a reader's `409 blob_bytes_missing`
// marks the blob row and wakes online writable holders (`attachmentRepair`).
// Holders verify their local plaintext against `slot.content_sha256`, upload
// fresh encrypted bytes under current KEKs, and rebind the slot (even if two
// writable holders race concurrently), so fresh installs automatically hydrate
// and clear `blob_bytes_missing` with zero security incidents.
test("lost attachment bytes self-heal automatically from online writable holders", async () => {
  world = await World.create();
  const { alice, bob, document, aliceDevice, bobDevice } =
    await sharedFolder(world);
  const store = await attachNotesAndVerifyPeer(
    world,
    aliceDevice,
    bobDevice,
    document,
  );

  const lost = await loseEveryBlobWithRepair();
  repairBlobs = lost.repair;
  expect(lost.count).toBeGreaterThan(0);

  await world.editDocument(alice, document, "seed\nafter blob loss\n");
  expect(await readText(bobDevice, world.documentRef(document))).toBe(
    "seed\nafter blob loss\n",
  );
  await attachAndBind(
    aliceDevice,
    store,
    document.documentId,
    "healthy.txt",
    "healthy sibling bytes",
  );
  await aliceDevice.idle();
  await bobDevice.idle();

  // Both Alice and Bob are online writable holders. When `fresh` hits
  // `409 blob_bytes_missing` on `notes.txt`, the API wakes them to repair,
  // and `fresh` converges on both attachments and clears `blob_bytes_missing`.
  const fresh = await world.newDevice(bob);
  expect(await readAttachmentText(fresh, world, document, "healthy.txt")).toBe(
    "healthy sibling bytes",
  );
  await expectHealedFreshInstall(
    world,
    fresh,
    document,
    "fresh install clears blob_bytes_missing after holder repair",
  );
  expect(countMissingBlobResponses(fresh)).toBeGreaterThanOrEqual(1);
  await aliceDevice.idle();
  await bobDevice.idle();
  expect(
    await documentRefusalCode(aliceDevice, document.documentId),
  ).toBeNull();
  expect(await documentRefusalCode(bobDevice, document.documentId)).toBeNull();
  expectNoSecurityIncidents(world);
}, 120_000);

// When only read-only holders are online during R2 blob loss, fresh installs
// record `409 blob_bytes_missing` once without starving healthy siblings or
// text sync, read-only holders stay clean (no upload or `write_access_denied`),
// and once an offline writable holder reconnects it discovers
// `hasMissingBlobBytes: true` on the container document listing and heals the
// fleet automatically without needing the missed WebSocket hint.
test("missing blob bytes stay coded while only read-only holders are online, then self-heal when an offline writer reconnects", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const carol = await world.register("carol");
  await world.addToOrganization(alice, carol);
  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  const document = await world.createDocument(alice, folder, "seed\n");

  const [aliceDevice] = alice.devices;
  const [carolDevice] = carol.devices;
  if (!aliceDevice || !carolDevice) {
    throw new Error("expected primary devices for alice and carol");
  }
  const carolLink = await carolDevice.sdk.userIdentities.createLink(
    "https://app.example.test",
  );
  await aliceDevice.sdk.userIdentities.verifyLink(carolLink);
  expect(
    await (await aliceDevice.tree()).shareWithUser(
      folder.id,
      carol.userId,
      "read",
    ),
  ).toBe(true);
  await aliceDevice.idle();
  expect(await readText(carolDevice, world.documentRef(document))).toBe(
    "seed\n",
  );
  await attachNotesAndVerifyPeer(world, aliceDevice, carolDevice, document);

  // Take the only writable holder offline before the blob store outage so she
  // misses the real-time `attachmentRepair` WebSocket hint.
  await aliceDevice.idle();
  aliceDevice.sdk.network.setMode("offline");

  const lost = await loseEveryBlobWithRepair();
  repairBlobs = lost.repair;
  expect(lost.count).toBeGreaterThan(0);

  const fresh = await world.newDevice(carol);
  await expect(
    readAttachmentText(fresh, world, document, "notes.txt", 3_000),
  ).rejects.toThrow("attachment notes.txt to hydrate");
  expect(countMissingBlobResponses(fresh)).toBe(1);
  expect(await documentRefusalCode(fresh, document.documentId)).toBe(
    "blob_bytes_missing",
  );

  // Carol (read-only online holder) must not attempt uploads or record
  // `write_access_denied`, and keeps her intact local copy.
  await carolDevice.idle();
  expect(
    carolDevice.transport.history.filter(
      ({ method, path }) =>
        method === "POST" && path === "/blobs/stages/multipart",
    ),
  ).toEqual([]);
  expect(
    await documentRefusalCode(carolDevice, document.documentId),
  ).toBeNull();
  expect(
    await readAttachmentText(carolDevice, world, document, "notes.txt"),
  ).toBe("attachment bytes");

  // Bring Alice back online: incremental container discovery reports
  // `hasMissingBlobBytes: true`, so she re-uploads and rebinds `notes.txt`
  // and `fresh` automatically hydrates and clears `blob_bytes_missing`.
  aliceDevice.sdk.network.setMode("online");
  await expectHealedFreshInstall(
    world,
    fresh,
    document,
    "fresh install clears blob_bytes_missing after offline writer reconnects",
  );
  await aliceDevice.idle();
  expect(
    await documentRefusalCode(aliceDevice, document.documentId),
  ).toBeNull();
  expectNoSecurityIncidents(world);
}, 120_000);
