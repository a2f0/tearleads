import { afterEach, expect, test } from "bun:test";
import { attachAndBind, readAttachmentText } from "../harness/attachments";
import { readDocument } from "../harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import { World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// #3588 Option 2B + B1 end-to-end:
// A document is linked across two folders with disjoint membership (Alice has
// write on Folder A only; Bob and Charlie have write on Parent B -> Folder B
// only; no non-owner member spans both folders). When Owner revokes Charlie
// from Parent B, B1 carries Folder B's rekey atomically, making the document's
// content-key bundle stale. Alice — who never learns Folder B's KEK or
// cleartext name — independently heals the stale bundle via Folder B's verified
// ML-KEM-1024 public key in `linkedContainerPublicPaths`, writes an edit, and
// attaches a blob. Bob decrypts both; revoked Charlie cannot decrypt either.
test("cross-boundary multi-linked document heals, edits, and attaches blobs without a spanning member", async () => {
  world = await World.create();
  const owner = await world.register("owner");
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  const charlie = await world.register("charlie");
  for (const member of [alice, bob, charlie]) {
    await world.addToOrganization(owner, member);
  }

  const parentA = await world.createFolder(owner, world.root(owner), "Org A");
  const folderA = await world.createFolder(owner, parentA, "Folder A");
  const parentB = await world.createFolder(owner, world.root(owner), "Org B");
  const folderB = await world.createFolder(
    owner,
    parentB,
    "Secret Folder B Name",
  );

  const document = await world.createDocument(owner, folderA, "v1 owner");
  await world.linkDocument(owner, document, folderB);

  // Disjoint grants: Alice only has Folder A; Bob & Charlie only have Parent B.
  await world.shareWithUser(owner, folderA, alice);
  await world.shareWithUser(owner, parentB, bob);
  await world.shareWithUser(owner, parentB, charlie);
  await expectAccess(world, document);

  // Verify Alice's projection exposes ONLY public manifest data for Folder B:
  // zero KEKs/wraps/keyrings and zero cleartext folder name.
  const aliceDevice = alice.devices[0];
  const bobDevice = bob.devices[0];
  if (!aliceDevice || !bobDevice) throw new Error("Expected initial devices");
  const aliceProjection = await aliceDevice.sdk.documents
    .workflowRuntime()
    .apiClient.getDocumentWriterProjection(document.documentId);
  if (!aliceProjection) throw new Error("Expected Alice document projection");
  expect(
    aliceProjection.authorizingContainerPaths.map((p) => p.containerId),
  ).toEqual([folderA.id]);
  expect(
    aliceProjection.linkedContainerPublicPaths?.map((p) => p.containerId),
  ).toEqual([folderB.id]);
  for (const publicEntry of aliceProjection.linkedContainerPublicPaths ?? []) {
    expect(Object.keys(publicEntry).sort()).toEqual([
      "containerId",
      "containerKeyEpoch",
      "path",
    ]);
    for (const bundle of publicEntry.path) {
      expect(Object.keys(bundle).sort()).toEqual([
        "event",
        "manifest",
        "manifestHash",
        "state",
      ]);
    }
  }

  // Revoke Charlie from Parent B -> B1 carries Folder B rekey, leaving the
  // document's content-key bundle stale while Alice has zero Folder B access.
  const folderBEpochBefore = await world.keyEpoch(owner, folderB);
  const docEpochBefore = await world.contentKeyEpoch(owner, document);
  await world.revoke(owner, parentB, charlie);
  expect(await world.keyEpoch(owner, folderB)).toBe(folderBEpochBefore + 1);

  // Alice (Folder A only!) heals the stale content-key bundle and writes
  // without waiting on Owner or Bob.
  await world.editDocument(alice, document, "v2 alice cross-boundary heal");
  expect(await world.contentKeyEpoch(owner, document)).toBe(docEpochBefore + 1);

  // Alice (still Folder A only!) also attaches a blob; its key is wrapped to
  // both Folder A and Folder B via ML-KEM-1024 public keys.
  const aliceStore = await readDocument(
    aliceDevice,
    world.documentRef(document),
  );
  if (!aliceStore) throw aliceDevice.failure("cannot open document for attach");
  await attachAndBind(
    aliceDevice,
    aliceStore,
    document.documentId,
    "handoff.txt",
    "secret cross-boundary payload",
  );

  // Bob (Folder B only!) decrypts both Alice's post-revocation edit and blob.
  await expectAccess(world, document);
  expect(
    await readAttachmentText(bobDevice, world, document, "handoff.txt"),
  ).toBe("secret cross-boundary payload");

  // Fresh devices for Bob and revoked Charlie: Bob reads everything; Charlie
  // cannot read the post-revocation edit or attachment.
  const bobFresh = await world.newDevice(bob);
  await world.newDevice(charlie);
  await expectAccess(world, document);
  expect(
    await readAttachmentText(bobFresh, world, document, "handoff.txt"),
  ).toBe("secret cross-boundary payload");
  expectNoSecurityIncidents(world);
}, 300_000);
