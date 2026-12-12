import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  attachmentBindings,
  blobAuditObjects,
  blobs,
} from "@tearleads/api-shared/schema";
import type { TestUser } from "@tearleads/test-utils";
import { isDocumentPurgeResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import {
  readBlobObjectText,
  uploadBlobObject,
} from "../../../test/helpers/blobObjectStore";
import type { CreatedDocumentFixture } from "../../../test/helpers/documentAcknowledgementFixture";
import { postDocumentPurge } from "../../../test/helpers/documentPurge";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
  createDocument,
  type StoredRootFixture,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registeredUser } from "../../../test/helpers/registerUser";
import { getDefaultApiServiceRuntime } from "../../services/runtime";

interface SeededAttachment {
  readonly bindingId: string;
  readonly blobId: string;
  readonly storageKey: string;
}

// Inserts a committed object-store-backed blob plus an active attachment
// binding to `document`. The blob bytes live in the runtime object store at
// `storageKey`, mirroring a promoted multipart upload. Given a `shared` blob,
// it binds that blob's existing row and bytes instead.
async function seedExternalBlobAttachment(input: {
  readonly document: CreatedDocumentFixture;
  readonly shared?: SeededAttachment;
  readonly slotId: string;
}): Promise<SeededAttachment> {
  const blobId = input.shared?.blobId ?? crypto.randomUUID();
  const storageKey =
    input.shared?.storageKey ?? `blob-object:${crypto.randomUUID()}`;
  const bindingId = crypto.randomUUID();

  if (input.shared === undefined) {
    // The production runtime's store, written through the multipart API the
    // upload flow uses, so a purge's effect on it can be observed.
    const bytes = `encrypted-blob-bytes:${blobId}`;
    await uploadBlobObject(
      getDefaultApiServiceRuntime().blobObjectStore,
      storageKey,
      bytes,
    );
    await db.insert(blobs).values({
      id: blobId,
      storageKey,
      sha256: `sha256:${blobId}`,
      byteLength: Buffer.byteLength(bytes, "utf8"),
    });
  }

  await db.insert(attachmentBindings).values({
    id: bindingId,
    documentId: input.document.id,
    slotId: input.slotId,
    blobId,
    documentManifestHash: input.document.manifestHash,
  });

  return { bindingId, blobId, storageKey };
}

/** A registered owner and their root, who create and purge documents. */
async function registeredOwnerRoot() {
  const owner = await registeredUser();
  return { owner, root: await bootstrapRoot(owner) };
}

// Bytes are retained for a later GC sweep, not reclaimed synchronously: a
// concurrent bind to a shared blob is a phantom this purge cannot see, so the
// irreversible byte deletion is deferred until reachability is re-checked.
async function purgeReclaimingNothing(input: {
  readonly document: CreatedDocumentFixture;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
}): Promise<void> {
  const response = await postDocumentPurge({
    documentId: input.document.id,
    documentManifestHash: input.document.manifestHash,
    owner: input.owner,
    root: input.root,
  });

  expect(response.status).toBe(200);
  const purged = await response.json();
  expect(isDocumentPurgeResponse(purged)).toBe(true);
  expect(purged.reclaimedBlobStorageKeys).toEqual([]);
}

/** The blob row survives, soft-deleted with dereferencedAt stamped. */
async function expectBlobDereferenced(blobId: string): Promise<void> {
  const blobRows = await db
    .select({ dereferencedAt: blobs.dereferencedAt, id: blobs.id })
    .from(blobs)
    .where(eq(blobs.id, blobId));
  expect(blobRows).toHaveLength(1);
  expect(blobRows[0]?.dereferencedAt).toBeInstanceOf(Date);
}

/** The encrypted bytes are still present in the object store. */
async function expectBytesRetained(storageKey: string): Promise<void> {
  expect(
    await readBlobObjectText(
      getDefaultApiServiceRuntime().blobObjectStore,
      storageKey,
    ),
  ).not.toBeNull();
}

async function countBindings(
  column:
    | typeof attachmentBindings.blobId
    | typeof attachmentBindings.documentId,
  value: string,
): Promise<number> {
  const rows = await db
    .select({ id: attachmentBindings.id })
    .from(attachmentBindings)
    .where(eq(column, value));
  return rows.length;
}

test("POST document purge soft-deletes an orphaned blob and retains its bytes", async () => {
  const purger = await registeredOwnerRoot();
  const created = await createDocument(purger);
  const attachment = await seedExternalBlobAttachment({
    document: created,
    slotId: "slot_purge_image",
  });
  await expectBytesRetained(attachment.storageKey);

  await purgeReclaimingNothing({ ...purger, document: created });

  await expectBlobDereferenced(attachment.blobId);
  // The purged document's own binding is gone.
  expect(
    await countBindings(attachmentBindings.blobId, attachment.blobId),
  ).toBe(0);
  await expectBytesRetained(attachment.storageKey);
});

test("POST document purge preserves a blob shared with another document", async () => {
  const purger = await registeredOwnerRoot();
  const documentToPurge = await createDocument(purger);
  const survivingDocument = await createDocument(purger);

  // Bind the same blob (and the same object-store bytes) to both documents.
  const shared = await seedExternalBlobAttachment({
    document: documentToPurge,
    slotId: "slot_shared_image",
  });
  await seedExternalBlobAttachment({
    document: survivingDocument,
    shared,
    slotId: "slot_shared_image",
  });

  // The blob still has an active binding on the surviving document, so its
  // bytes must not be reclaimed.
  await purgeReclaimingNothing({ ...purger, document: documentToPurge });

  // The purged document's own binding is gone, but the blob row survives.
  expect(
    await countBindings(attachmentBindings.documentId, documentToPurge.id),
  ).toBe(0);
  expect(
    await countBindings(attachmentBindings.documentId, survivingDocument.id),
  ).toBe(1);
  const blobRows = await db
    .select({ id: blobs.id })
    .from(blobs)
    .where(eq(blobs.id, shared.blobId));
  expect(blobRows).toHaveLength(1);
  await expectBytesRetained(shared.storageKey);
});

// Simulate a replace/detach that retains its binding as history.
async function markBindingDetached(bindingId: string): Promise<void> {
  await db
    .update(attachmentBindings)
    .set({ detachedAt: new Date("2026-06-01T00:00:00.000Z") })
    .where(eq(attachmentBindings.id, bindingId));
}

// Detached bindings and the blob registry retain metadata, not live blob
// bytes. A purge that removes the final active binding starts the GC grace
// clock even if another document's detached binding still names the blob.
test("POST document purge dereferences a blob retained only in another document's history", async () => {
  const purger = await registeredOwnerRoot();
  const documentToPurge = await createDocument(purger);
  const survivingDocument = await createDocument(purger);

  // The blob is actively bound on the document we purge...
  const shared = await seedExternalBlobAttachment({
    document: documentToPurge,
    slotId: "slot_shared_image",
  });
  // ...and only retained as a detached binding on the surviving document.
  const survivingBinding = await seedExternalBlobAttachment({
    document: survivingDocument,
    shared,
    slotId: "slot_shared_image",
  });
  await markBindingDetached(survivingBinding.bindingId);
  // The blob registry row a bind writes before live pruning.
  await db
    .insert(blobAuditObjects)
    .values({
      blobId: shared.blobId,
      sha256: `sha256:${shared.blobId}`,
      byteLength: 16,
      liveStorageKey: shared.storageKey,
      organizationId: asVerifiedContainerManifest(purger.root.bundle).state
        .organizationId,
      retentionMode: "live_only",
      historicalBytesRetained: false,
    })
    .onConflictDoNothing();

  await purgeReclaimingNothing({ ...purger, document: documentToPurge });

  await expectBlobDereferenced(shared.blobId);
  const auditObjectRows = await db
    .select({ blobId: blobAuditObjects.blobId })
    .from(blobAuditObjects)
    .where(eq(blobAuditObjects.blobId, shared.blobId));
  expect(auditObjectRows).toHaveLength(1);
  // Physical deletion is delayed until the GC grace period expires.
  await expectBytesRetained(shared.storageKey);
});

// Regression for the replace-then-purge leak (issue #1041 / scrub finding #8):
// a blob whose only remaining references are this document's own DETACHED
// bindings (e.g. left behind by a replace) must be reclaimed on purge. The old
// candidate set considered only ACTIVE bindings, so such blobs leaked forever.
test("POST document purge soft-deletes detached document-only blobs", async () => {
  const purger = await registeredOwnerRoot();
  const created = await createDocument(purger);

  // Original blob, later "replaced": its binding is detached but retained.
  const replaced = await seedExternalBlobAttachment({
    document: created,
    slotId: "slot_replaced_image",
  });
  await markBindingDetached(replaced.bindingId);
  // The current blob occupying the slot after the replace.
  const current = await seedExternalBlobAttachment({
    document: created,
    slotId: "slot_replaced_image",
  });

  // Both the replaced (detached) and current blobs were referenced only by this
  // document, so both are orphaned — soft-deleted with bytes retained, nothing
  // reclaimed synchronously.
  await purgeReclaimingNothing({ ...purger, document: created });

  for (const attachment of [replaced, current]) {
    await expectBlobDereferenced(attachment.blobId);
    await expectBytesRetained(attachment.storageKey);
  }
});
