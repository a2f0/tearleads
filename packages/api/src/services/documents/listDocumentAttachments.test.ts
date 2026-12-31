import { expect, test } from "bun:test";
import {
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import {
  accessEvents,
  attachmentBindings,
  blobContentKeyEpochs,
  blobContentKeyTargets,
  blobContentWriteHeaders,
  blobs,
} from "@tearleads/api-shared/schema";
import {
  type AttachmentBindAccessEventBody,
  CONTENT_RECORD_ENCRYPTION_SUITE,
  computeAccessEventBodyHash,
  computeAccessEventHash,
  type KeyingCanonicalJson,
  signAccessEvent,
  toFingerprint,
  type UnsignedAccessEvent,
  type WriteHeader,
} from "@tearleads/crypto";
import { eq } from "drizzle-orm";
import { registerServiceUser } from "../../../test/helpers/auth/registerServiceUser";
import { contentKeyEnvelopeFixture } from "../../../test/helpers/contentKeyEnvelope";
import { createCurrentDocumentProjection } from "../../../test/helpers/currentProtocolProjection";
import {
  createRecordingDb,
  createServiceTestRuntime,
} from "../../../test/helpers/serviceRuntime";
import { resolveCurrentBlobKekTargets } from "../../access/read/blobKekTargets";
import {
  ListDocumentAttachmentsError,
  listDocumentAttachments,
} from "./listDocumentAttachments";

async function createReadableDocument(input: {
  containerId: string;
  createdByFingerprint: string;
  organizationId: string;
  signerPrivateKey: Uint8Array;
  signerUserId: string;
}) {
  return createCurrentDocumentProjection({
    containerIds: [input.containerId],
    createdByFingerprint: input.createdByFingerprint,
    manifestHash: randomHash(),
    organizationId: input.organizationId,
    signerPrivateKey: input.signerPrivateKey,
    signerUserId: input.signerUserId,
  });
}

function randomHash(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function createBlob() {
  const [blob] = await db
    .insert(blobs)
    .values({
      byteLength: 10,
      sha256: "sha256",
      storageKey: crypto.randomUUID(),
    })
    .returning({ id: blobs.id });

  if (!blob) {
    throw new Error("Failed to create service test blob");
  }

  return blob;
}

async function createBlobContentKeyBundle(input: { blobId: string }) {
  const currentTargets = await resolveCurrentBlobKekTargets(input.blobId, db);
  const [epoch] = await db
    .insert(blobContentKeyEpochs)
    .values({
      blobId: input.blobId,
      contentKeyEpoch: 1,
      targetHash: currentTargets.blobKeyTargetHash,
    })
    .returning({ id: blobContentKeyEpochs.id });
  if (!epoch) {
    throw new Error("Failed to create service test blob content-key epoch");
  }

  const targets = currentTargets.targets.map((target) => ({
    ...target,
    ...contentKeyEnvelopeFixture(
      "Blob",
      `wrapped-key:${target.bindingId}:${target.containerId}`,
    ),
  }));
  await db.insert(blobContentKeyTargets).values(
    targets.map((target) => ({
      blobContentKeyEpochId: epoch.id,
      bundleTargetHash: currentTargets.blobKeyTargetHash,
      ...target,
    })),
  );
  const writeHeader: WriteHeader = {
    dependencyManifestHashes: [],
    version: 1,
    accessManifestHash: currentTargets.blobAccessManifestHash,
    ciphertextHash: "sha256",
    contentKeyEpoch: 1,
    contentRecordId: input.blobId,
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    metadataHash: "metadata-hash",
    nonceDomainHash: randomHash(),
    objectId: input.blobId,
    objectKind: "blob",
    organizationId: currentTargets.organizationId,
    signature: "signature",
    signedAt: new Date().toISOString(),
    targetHash: currentTargets.blobKeyTargetHash,
    writerDeviceId: "list-attachments-test",
    writerKeyFingerprint: randomHash(),
    writerUserId: crypto.randomUUID(),
  };
  await db.insert(blobContentWriteHeaders).values({
    authorization: currentTargets,
    blobId: input.blobId,
    contentKeyEpoch: writeHeader.contentKeyEpoch,
    contentRecordId: writeHeader.contentRecordId,
    header: writeHeader,
    headerHash: randomHash(),
    nonceDomainHash: writeHeader.nonceDomainHash,
    organizationId: writeHeader.organizationId,
    recordId: input.blobId,
  });

  return {
    blobId: input.blobId,
    contentKeyEpoch: 1,
    targetHash: currentTargets.blobKeyTargetHash,
    targets,
  };
}

async function expectListDocumentAttachmentsError(
  promise: Promise<unknown>,
): Promise<ListDocumentAttachmentsError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ListDocumentAttachmentsError);
    return error as ListDocumentAttachmentsError;
  }

  throw new Error("Expected listDocumentAttachments to fail");
}

test.each([1, 2, 4])(
  "listDocumentAttachments set-loads %i active attachment bundles",
  async (count) => {
    const { registration, user } = await registerServiceUser();
    const document = await createReadableDocument({
      containerId: registration.rootContainerId,
      createdByFingerprint: await toFingerprint(user.signing.signingPublicKey),
      organizationId: registration.organizationId,
      signerPrivateKey: user.signing.signingPrivateKey,
      signerUserId: registration.userId,
    });
    const activeBlob = await createBlob();
    const detachedBlob = await createBlob();
    const bindingId = crypto.randomUUID();
    const bindingBody: AttachmentBindAccessEventBody = {
      bindingId,
      blobId: activeBlob.id,
      documentId: document.id,
      documentManifestHash: document.manifestHash,
      eventType: "attachment.bind",
      expectedBindingId: null,
      slotId: "active-slot",
    };
    const unsignedBindingEvent: UnsignedAccessEvent = {
      bodyHash: await computeAccessEventBodyHash(
        bindingBody as unknown as KeyingCanonicalJson,
      ),
      dependencyManifestHashes: [document.manifestHash],
      eventId: crypto.randomUUID(),
      eventType: "attachment.bind",
      objectId: activeBlob.id,
      objectKind: "blob",
      organizationId: registration.organizationId,
      previousManifestHash: null,
      signedAt: new Date().toISOString(),
      signerDeviceId: "list-attachments-test",
      signerKeyFingerprint: await toFingerprint(user.signing.signingPublicKey),
      signerUserId: registration.userId,
      version: 1,
    };
    const bindingEvent = await signAccessEvent(
      unsignedBindingEvent,
      user.signing.signingPrivateKey,
    );
    const attachmentEventHash = await computeAccessEventHash(bindingEvent);
    await db.insert(accessEvents).values({
      ...bindingEvent,
      body: bindingBody as unknown as KeyingCanonicalJson,
      eventHash: attachmentEventHash,
      signedAt: new Date(bindingEvent.signedAt),
    });
    const [activeBinding] = await db
      .insert(attachmentBindings)
      .values({
        id: bindingId,
        attachmentEventHash,
        blobId: activeBlob.id,
        documentId: document.id,
        documentManifestHash: document.manifestHash,
        slotId: "active-slot",
      })
      .returning({ id: attachmentBindings.id });
    await db.insert(attachmentBindings).values({
      attachmentEventHash: `attachment-event:${detachedBlob.id}`,
      blobId: detachedBlob.id,
      detachedAt: new Date(),
      documentId: document.id,
      documentManifestHash: document.manifestHash,
      slotId: "detached-slot",
    });
    if (!activeBinding) {
      throw new Error("Failed to create service test attachment binding");
    }
    const contentKeyBundle = await createBlobContentKeyBundle({
      blobId: activeBlob.id,
    });

    for (let index = 1; index < count; index += 1) {
      const blob = await createBlob();
      const body = {
        ...bindingBody,
        bindingId: crypto.randomUUID(),
        blobId: blob.id,
        slotId: `slot-${index}`,
      };
      const event = await signAccessEvent(
        {
          ...unsignedBindingEvent,
          eventId: crypto.randomUUID(),
          objectId: blob.id,
          bodyHash: await computeAccessEventBodyHash(
            body as unknown as KeyingCanonicalJson,
          ),
        },
        user.signing.signingPrivateKey,
      );
      const eventHash = await computeAccessEventHash(event);
      await db.insert(accessEvents).values({
        ...event,
        body: body as unknown as KeyingCanonicalJson,
        eventHash,
        signedAt: new Date(event.signedAt),
      });
      await db.insert(attachmentBindings).values({
        id: body.bindingId,
        blobId: blob.id,
        documentId: document.id,
        documentManifestHash: document.manifestHash,
        attachmentEventHash: eventHash,
        slotId: body.slotId,
      });
      await createBlobContentKeyBundle({ blobId: blob.id });
    }
    const recording = createRecordingDb();

    const listed = await listDocumentAttachments(
      createServiceTestRuntime(recording.db),
      {
        documentId: document.id,
        userId: registration.userId,
      },
    );
    const attachments = [...listed.attachments];

    expect(attachments).toHaveLength(count);
    const counter = { statements: 0 };
    const repeated = await withDatabaseStatementCounter(counter, () =>
      listDocumentAttachments(createServiceTestRuntime(), {
        documentId: document.id,
        userId: registration.userId,
      }),
    );
    expect(repeated).toEqual(listed);
    console.info("attachments", { count, statements: counter.statements });
    expect(counter.statements).toBeLessThanOrEqual(21);
    attachments.sort((left, right) =>
      left.blobId === activeBlob.id
        ? -1
        : right.blobId === activeBlob.id
          ? 1
          : 0,
    );
    expect(attachments[0]).toMatchObject({
      bindingId: activeBinding.id,
      blobId: activeBlob.id,
      contentKeyBundle,
      documentManifestHash: document.manifestHash,
      previousBindingId: null,
      slotId: "active-slot",
    });
    expect(attachments[0]?.bindingEvent?.eventHash).toBeTruthy();
    expect(attachments[0]?.blobKekTargets?.blobAccessManifestHash).toBeTruthy();
    expect(attachments[0]?.writeHeader).toBeTruthy();
    expect(attachments[0]?.writeAuthorization).toMatchObject({
      blobAccessManifestHash:
        attachments[0]?.blobKekTargets?.blobAccessManifestHash,
      blobKeyTargetHash: contentKeyBundle.targetHash,
    });
    // The write commits to the current target hash, so the listing omits its
    // set; the reader refills it from `blobKekTargets`.
    const { targetHash: writeTargetHash } = attachments[0]?.writeHeader ?? {};
    expect(writeTargetHash).toBe(
      attachments[0]?.blobKekTargets?.blobKeyTargetHash,
    );
    expect(attachments[0]?.writeAuthorization).not.toHaveProperty("targets");
    expect(recording.calls.get("select") ?? 0).toBeGreaterThan(0);

    await db
      .update(attachmentBindings)
      .set({ attachmentEventHash: randomHash() })
      .where(eq(attachmentBindings.id, bindingId));
    const damaged = await expectListDocumentAttachmentsError(
      listDocumentAttachments(createServiceTestRuntime(), {
        documentId: document.id,
        userId: registration.userId,
      }),
    );
    expect(damaged.status).toBe(409);
    expect(damaged.message).toBe("Attachment binding event missing");
  },
);

test("listDocumentAttachments reports not-found and forbidden cases", async () => {
  const { registration, user } = await registerServiceUser();
  const other = await registerServiceUser();
  const document = await createReadableDocument({
    containerId: registration.rootContainerId,
    createdByFingerprint: await toFingerprint(user.signing.signingPublicKey),
    organizationId: registration.organizationId,
    signerPrivateKey: user.signing.signingPrivateKey,
    signerUserId: registration.userId,
  });

  const missing = await expectListDocumentAttachmentsError(
    listDocumentAttachments(createServiceTestRuntime(), {
      documentId: crypto.randomUUID(),
      userId: registration.userId,
    }),
  );
  expect(missing.status).toBe(404);
  expect(missing.message).toBe("Document not found");

  const forbidden = await expectListDocumentAttachmentsError(
    listDocumentAttachments(createServiceTestRuntime(), {
      documentId: document.id,
      userId: other.registration.userId,
    }),
  );
  expect(forbidden.status).toBe(403);
  expect(forbidden.message).toBe("Forbidden");
});
