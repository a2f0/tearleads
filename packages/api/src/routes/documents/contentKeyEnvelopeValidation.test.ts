import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  documentContentKeyEpochs,
  documentContentKeyTargets,
} from "@tearleads/api-shared/schema";
import { DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE } from "@tearleads/crypto";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { eq } from "drizzle-orm";
import {
  blobAttachmentTestRuntime,
  buildBind,
  stageBlob,
} from "../../../test/helpers/blobs/blobAttachmentKit";
import { postJson } from "../../../test/helpers/containers/containerMutationRoutes";
import { buildMalformedContentKeyEnvelopes } from "../../../test/helpers/documents/createDocumentFixtures";
import {
  createDocumentRequest,
  registeredRoot,
  registeredRootDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import {
  decodeServedDocumentProjection,
  queryDocumentWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import {
  BlobMutationError,
  bindBlobAttachment,
} from "../../services/blobs/blobMutations";
import { createDocument as submitDocument } from "../../services/documents/documentMutations";

test("document creation rejects malformed key envelopes without consuming the signed event", async () => {
  const { owner, root } = await registeredRoot();
  const request = await createDocumentRequest({ owner, root });
  const target = request.contentKeyBundle.targets[0];
  if (!target) throw new Error("Expected document target");
  // Each case names the envelope diagnostic it must produce: a bare 400 would
  // also be returned by the coverage and signature guards that run first.
  const malformed = buildMalformedContentKeyEnvelopes("Document", target);
  for (const { envelope, expected } of malformed) {
    const mutatedRequest = {
      ...request,
      contentKeyBundle: { ...request.contentKeyBundle, targets: [envelope] },
    };
    const response = await postJson({
      path: "/documents",
      request: mutatedRequest,
      token: owner.token,
    });
    const body = await response.text();
    expect({ status: response.status, body }).toMatchObject({ status: 400 });
    expect(body).toContain("Invalid request");
    // Exercise the cryptographic workflow too: the earlier schema guard must
    // not turn the verifier regression into a test of an unrelated rejection.
    await expect(
      submitDocument(blobAttachmentTestRuntime, {
        fingerprint: owner.fingerprint,
        request: mutatedRequest,
        userId: owner.userId,
      }),
    ).rejects.toThrow(expected);
  }
  const accepted = await postJson({
    path: "/documents",
    request,
    token: owner.token,
  });
  expect(accepted.status, await accepted.clone().text()).toBe(200);
});

test("blob binding rejects malformed key envelopes without promoting or consuming the stage", async () => {
  const { created: document, owner, root } = await registeredRootDocument();
  const blobId = crypto.randomUUID();
  const { request } = await buildBind({
    blobId,
    document,
    owner,
    root,
    stagedBlob: await stageBlob(owner, blobId),
  });
  const target = request.contentKeyBundle.targets[0];
  if (!target) throw new Error("Expected blob target");
  const malformed = buildMalformedContentKeyEnvelopes("Blob", target);
  for (const { envelope, expected } of malformed) {
    const rejected = bindBlobAttachment(blobAttachmentTestRuntime, {
      blobId,
      fingerprint: owner.fingerprint,
      request: {
        ...request,
        contentKeyBundle: { ...request.contentKeyBundle, targets: [envelope] },
      },
      sessionId: "envelope-validation",
      userId: owner.userId,
    });
    await expect(rejected).rejects.toBeInstanceOf(BlobMutationError);
    await expect(rejected).rejects.toMatchObject({ status: 400 });
    await expect(rejected).rejects.toThrow(expected);
  }
  const accepted = await bindBlobAttachment(blobAttachmentTestRuntime, {
    blobId,
    fingerprint: owner.fingerprint,
    request,
    sessionId: "envelope-validation",
    userId: owner.userId,
  });
  expect(accepted.blobId).toBe(blobId);
});

// The submission gate's counterpart. Reads go through
// `assertStoredTargetsMatchCurrent`, which validates no envelope, so an
// unrecognized metadata key never makes a row unprojectable. This pins that:
// routing the projection through `assertSubmittedTargetsMatchCurrent` instead
// fails it with `document_projection_state_invalid`, and no client-side heal
// could reach that row.
test("a stored envelope with an unrecognized metadata key still projects", async () => {
  const { created: document, owner } = await registeredRootDocument();

  const [epoch] = await db
    .select({ id: documentContentKeyEpochs.id })
    .from(documentContentKeyEpochs)
    .where(eq(documentContentKeyEpochs.documentId, document.id));
  if (!epoch) throw new Error("Expected a stored content-key epoch");
  const [stored] = await db
    .select()
    .from(documentContentKeyTargets)
    .where(eq(documentContentKeyTargets.documentContentKeyEpochId, epoch.id));
  if (!stored) throw new Error("Expected a stored content-key target");
  const kemCipherText = isPlainObject(stored.wrappingMetadata)
    ? Reflect.get(stored.wrappingMetadata, "kemCipherText")
    : undefined;
  if (typeof kemCipherText !== "string")
    throw new Error("Expected a stored wrap KEM ciphertext");
  // The envelope stays decryptable; only an unrecognized key is added.
  await db
    .update(documentContentKeyTargets)
    .set({
      wrappingMetadata: {
        kemCipherText,
        suite: DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE,
        unrecognized: "carried",
      },
    })
    .where(eq(documentContentKeyTargets.id, stored.id));

  const projection = await queryDocumentWriterProjectionRequest(
    document.id,
    owner.token,
  );
  const body = await projection.text();
  expect({ status: projection.status, body }).toMatchObject({ status: 200 });
  expect(body).toContain('"unrecognized":"carried"');
  decodeServedDocumentProjection(JSON.parse(body));
});
