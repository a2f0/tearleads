import { afterEach, expect, test } from "bun:test";
import {
  attachAndBind,
  listServerAttachmentSlotIds,
  readAttachmentText,
} from "@tearleads/bob-and-alice/harness/attachments";
import {
  readDocument,
  readText,
} from "@tearleads/bob-and-alice/harness/documentReads";
import { expectNoSecurityIncidents } from "@tearleads/bob-and-alice/harness/expectations";
import { until } from "@tearleads/bob-and-alice/harness/until";
import { World } from "@tearleads/bob-and-alice/harness/world";
import { selectValue } from "../harness/databaseSnapshot";
import { sharedFolder } from "../harness/sharedFolder";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const RANSOM_NOTE = "LOCKED BY RANSOMWARE: send 10 BTC to recover your files\n";

// A compromised write collaborator overwrites shared documents with ransom
// notes. Because Loro preserves the complete causal operation log, revoking
// the attacker and restoring each document forward from its pre-attack history
// stop (`openHistory` + `restoreContent`) converges every honest device with
// zero security incidents and attributes the ransomware upload via
// `verifyHistory`.
test("CRDT history recovers text after a compromised writer encrypts shared documents and is revoked", async () => {
  world = await World.create();
  const {
    alice,
    bob,
    folder,
    document: doc1,
    aliceDevice,
    bobDevice,
  } = await sharedFolder(world);
  const doc2 = await world.createDocument(alice, folder, "ledger v1\n");
  const ref1 = world.documentRef(doc1);
  const ref2 = world.documentRef(doc2);
  await world.editDocument(alice, doc1, "seed\nquarterly plan\n");
  expect(await readText(bobDevice, ref1)).toBe("seed\nquarterly plan\n");
  expect(await readText(bobDevice, ref2)).toBe("ledger v1\n");

  // Compromised Bob overwrites every writable document with a ransom note.
  await world.editDocument(bob, doc1, RANSOM_NOTE, bobDevice);
  await world.editDocument(bob, doc2, RANSOM_NOTE, bobDevice);
  expect(await readText(aliceDevice, ref1)).toBe(RANSOM_NOTE);
  expect(await readText(aliceDevice, ref2)).toBe(RANSOM_NOTE);
  const aliceFresh = await world.newDevice(alice);
  expect(await readText(aliceFresh, ref1)).toBe(RANSOM_NOTE);
  expect(await readText(aliceFresh, ref2)).toBe(RANSOM_NOTE);

  // Alice evicts Bob from the folder, verifies provenance on `doc1`, and
  // restores both documents forward to the stop immediately before the ransom
  // note.
  await world.revoke(alice, folder, bob);

  const localId1 = await aliceDevice.sdk.documents.findLocalIdByDocumentId(
    doc1.documentId,
  );
  if (!localId1) throw aliceDevice.failure("missing localId for doc1");
  const verified = await aliceDevice.sdk.documents.verifyHistory(localId1);
  expect(verified?.status).toBe("verified");
  if (verified?.status !== "verified") {
    throw aliceDevice.failure("expected verified history for doc1");
  }
  expect(
    verified.ranges.some((range) => range.writerUserId === bob.userId),
  ).toBe(true);

  for (const [doc, ref, expectedText] of [
    [doc1, ref1, "seed\nquarterly plan\n"],
    [doc2, ref2, "ledger v1\n"],
  ] as const) {
    const localId = await aliceDevice.sdk.documents.findLocalIdByDocumentId(
      doc.documentId,
    );
    if (!localId)
      throw aliceDevice.failure(`missing localId for ${doc.documentId}`);
    const history = await aliceDevice.sdk.documents.openHistory(localId);
    if (!history)
      throw aliceDevice.failure(`missing history for ${doc.documentId}`);
    try {
      const preAttackIndex = history.stops.findLastIndex(
        (_stop, index) => history.viewAt(index).text === expectedText,
      );
      expect(preAttackIndex).toBeGreaterThanOrEqual(0);
      const store = await readDocument(aliceDevice, ref);
      if (!store) throw aliceDevice.failure(`cannot open ${doc.documentId}`);
      expect(await store.restoreContent(history.viewAt(preAttackIndex))).toBe(
        true,
      );
    } finally {
      history.close();
    }
    await aliceDevice.idle();
    world.model.edit(doc.documentId, alice.userId, expectedText);
  }

  // Every honest device converges on the restored text, while revoked Bob
  // still sees only the pre-revocation ransom note and cannot write again.
  expect(await readText(aliceFresh, ref1)).toBe("seed\nquarterly plan\n");
  expect(await readText(aliceFresh, ref2)).toBe("ledger v1\n");
  const afterRecovery = await world.newDevice(alice);
  expect(await readText(afterRecovery, ref1)).toBe("seed\nquarterly plan\n");
  expect(await readText(afterRecovery, ref2)).toBe("ledger v1\n");
  expect(await readText(bobDevice, ref1)).toBe(RANSOM_NOTE);
  expectNoSecurityIncidents(world);
}, 180_000);

// Within the 24-hour blob GC grace period, a writer who revokes the attacker
// and restores a pre-attack history stop (`restoreContent(history.viewAt(...))`)
// recovers BOTH text and detached attachments — even on a brand-new device that
// never cached the attachment locally — by verifying and decrypting the
// detached blob through the rotated container KEK keyring and re-uploading it
// with a fresh DEK wrapped strictly to current post-revocation targets.
test("history restore recovers ransomware-detached attachments during the retention grace period", async () => {
  world = await World.create();
  const { alice, bob, folder, document, aliceDevice, bobDevice } =
    await sharedFolder(world);
  const ref = world.documentRef(document);
  const aliceStore = await readDocument(aliceDevice, ref);
  if (!aliceStore) throw aliceDevice.failure("cannot open document");
  const slotId = await attachAndBind(
    aliceDevice,
    aliceStore,
    document.documentId,
    "contract.txt",
    "signed contract bytes",
  );
  const aliceApi = aliceDevice.sdk.documents.workflowRuntime().apiClient;
  const bobApi = bobDevice.sdk.documents.workflowRuntime().apiClient;
  const beforeAttachments = await aliceApi.listDocumentAttachments(
    document.documentId,
    { refresh: true },
  );
  const originalBlobId = beforeAttachments?.attachments.find(
    (entry) => entry.slotId === slotId,
  )?.blobId;
  expect(originalBlobId).toBeTruthy();
  expect(
    await readAttachmentText(bobDevice, world, document, "contract.txt"),
  ).toBe("signed contract bytes");

  // Compromised Bob detaches the attachment and overwrites the text with a
  // ransom note.
  const bobStore = await readDocument(bobDevice, ref);
  if (!bobStore) throw bobDevice.failure("cannot open document on Bob");
  bobStore.removeAttachment(slotId);
  await bobStore.setText(RANSOM_NOTE);
  await until(
    async () =>
      (await listServerAttachmentSlotIds(bobDevice, document.documentId))
        .length === 0,
    "Bob's ransomware detach to clear server attachment bindings",
  );
  await bobDevice.idle();

  // The live-only blob download endpoint still rejects detached blobs (404),
  // while the dereferenced `blobs` row survives in its GC grace period.
  expect(
    await aliceApi.getBlobBytes(originalBlobId ?? "", {
      reportErrors: false,
    }),
  ).toBeNull();
  expect(
    Number(
      await selectValue(
        "SELECT count(*)::int FROM public.blobs WHERE dereferenced_at IS NOT NULL",
      ),
    ),
  ).toBeGreaterThan(0);

  // Alice syncs the attack and revokes Bob; revoked Bob cannot list
  // recoverable detached attachments (403).
  expect(await readText(aliceDevice, ref)).toBe(RANSOM_NOTE);
  await world.revoke(alice, folder, bob);
  expect(
    await bobApi.listRecoverableDocumentAttachments(document.documentId, {
      reportErrors: false,
    }),
  ).toBeNull();
  expect(
    bobDevice.transport.history.some(
      (exchange) =>
        exchange.path ===
          `/documents/${document.documentId}/attachments/recoverable` &&
        exchange.status === 403,
    ),
  ).toBe(true);

  // Restore from a fresh device that ONLY synced after the attack and never
  // held `contract.txt` locally, proving recovery works purely from the API's
  // retention grace period through the post-revocation container KEK keyring.
  const aliceFresh = await world.newDevice(alice);
  expect(await readText(aliceFresh, ref)).toBe(RANSOM_NOTE);
  const freshLocalId = await aliceFresh.sdk.documents.findLocalIdByDocumentId(
    document.documentId,
  );
  if (!freshLocalId) throw aliceFresh.failure("missing localId on aliceFresh");
  const history = await aliceFresh.sdk.documents.openHistory(freshLocalId);
  if (!history) throw aliceFresh.failure("missing history on aliceFresh");
  try {
    const preAttackIndex = history.stops.findLastIndex(
      (_stop, index) => history.viewAt(index).attachments.length > 0,
    );
    expect(preAttackIndex).toBeGreaterThanOrEqual(0);
    expect(history.viewAt(preAttackIndex).text).toBe("seed\n");
    const liveStore = await readDocument(aliceFresh, ref);
    if (!liveStore) throw aliceFresh.failure("cannot reopen document");
    expect(await liveStore.restoreContent(history.viewAt(preAttackIndex))).toBe(
      true,
    );
    await aliceFresh.idle();
    expect(liveStore.getSnapshot().text).toBe("seed\n");
    expect(liveStore.getSnapshot().attachments.map((a) => a.name)).toEqual([
      "contract.txt",
    ]);
  } finally {
    history.close();
  }

  // Wait for the recovered attachment to upload and bind under a fresh blobId.
  await until(
    async () =>
      (
        await listServerAttachmentSlotIds(aliceFresh, document.documentId)
      ).includes(slotId),
    "recovered attachment to re-bind on the server",
  );
  const afterAttachments = await aliceFresh.sdk.documents
    .workflowRuntime()
    .apiClient.listDocumentAttachments(document.documentId, { refresh: true });
  const recoveredBlobId = afterAttachments?.attachments.find(
    (entry) => entry.slotId === slotId,
  )?.blobId;
  expect(recoveredBlobId).toBeTruthy();
  expect(recoveredBlobId).not.toBe(originalBlobId);
  expect(
    aliceFresh.transport.history.some(
      (exchange) =>
        exchange.path ===
          `/documents/${document.documentId}/attachments/recoverable` &&
        exchange.status === 200,
    ),
  ).toBe(true);

  // Every honest device — including an older device and a brand-new install
  // enrolled after recovery — converges on both text and recovered file bytes.
  expect(await readText(aliceDevice, ref)).toBe("seed\n");
  expect(
    await readAttachmentText(aliceDevice, world, document, "contract.txt"),
  ).toBe("signed contract bytes");
  const afterRecovery = await world.newDevice(alice);
  expect(await readText(afterRecovery, ref)).toBe("seed\n");
  expect(
    await readAttachmentText(afterRecovery, world, document, "contract.txt"),
  ).toBe("signed contract bytes");
  expectNoSecurityIncidents(world);
}, 180_000);
