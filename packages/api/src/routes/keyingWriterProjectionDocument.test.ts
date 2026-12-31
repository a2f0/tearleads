import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessManifestDocumentLinkProjection,
  accessManifests,
  containerKeyEpochs,
  containerKeyWraps,
  documentContentKeyEpochs,
  documentContentKeyTargets,
} from "@tearleads/api-shared/schema";
import type { KeyingCanonicalJson } from "@tearleads/crypto";
import { DOCUMENT_PROJECTION_ERROR_CODES } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import {
  linkDocumentToChild,
  rootDocumentWithChild,
} from "../../test/helpers/documents/documentLinkMutation";
import { createChildContainer } from "../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  kekStateFromContainerResponse,
  registeredRootDocument,
} from "../../test/helpers/keyingWriterProjectionKit";
import { moveContainer } from "../../test/helpers/keyingWriterProjectionMove";
import { registeredUser } from "../../test/helpers/registerUser";
import {
  expectServedDocumentProjection,
  queryDocumentProjectionItem,
} from "../../test/helpers/servedWriterProjection";

test("POST /documents/writer-projections/query returns document targets and authorizing paths", async () => {
  const { created, owner } = await registeredRootDocument();

  const projection = await expectServedDocumentProjection(
    created.id,
    owner.token,
  );
  expect(projection.documentId).toBe(created.id);
  expect(projection.documentManifest.manifestHash).toBe(created.manifestHash);
  expect(projection.documentManifest.event.eventHash).toBe(
    Reflect.get(created.accessManifest.event, "eventHash"),
  );
  expect(projection.documentManifest.event.body).toMatchObject({
    eventType: "document.link",
  });
  expect(projection.documentKekTargets.documentKeyTargetHash).toBe(
    created.targetHash,
  );
  expect(projection.contentKeyBundle.targetHash).toBe(created.targetHash);
  expect(projection.authorizingContainerPaths).toHaveLength(1);
});

test("POST /documents/writer-projections/query emits the coded document_not_found 404 for an unknown document", async () => {
  const owner = await registeredUser();
  const missingId = crypto.randomUUID();

  expect(await queryDocumentProjectionItem(missingId, owner.token)).toEqual({
    documentId: missingId,
    failure: {
      code: "document_not_found",
      error: "Document not found",
      status: 404,
    },
  });
});

test("POST /documents/writer-projections/query rejects tampered content-key targets", async () => {
  const { created, owner } = await registeredRootDocument();
  const [contentKeyEpoch] = await db
    .select({ id: documentContentKeyEpochs.id })
    .from(documentContentKeyEpochs)
    .where(eq(documentContentKeyEpochs.documentId, created.id))
    .limit(1);
  invariant(contentKeyEpoch, "expected document content-key epoch");

  await db
    .update(documentContentKeyTargets)
    .set({
      containerKeyEpochId: "tampered-container-key-epoch",
    })
    .where(
      eq(
        documentContentKeyTargets.documentContentKeyEpochId,
        contentKeyEpoch.id,
      ),
    );

  expect(
    await queryDocumentProjectionItem(created.id, owner.token),
  ).toMatchObject({
    documentId: created.id,
    failure: expect.objectContaining({ status: 409 }),
  });
});

test("POST /documents/writer-projections/query rejects stale document KEK targets", async () => {
  const { created, owner } = await registeredRootDocument();

  await db.insert(accessManifestDocumentLinkProjection).values({
    containerId: crypto.randomUUID(),
    documentId: created.id,
    manifestHash: created.manifestHash,
  });

  expect(await queryDocumentProjectionItem(created.id, owner.token)).toEqual({
    documentId: created.id,
    failure: {
      code: "document_projection_kek_targets_unavailable",
      error: "Container manifest head missing",
      status: 409,
    },
  });
});

test("POST /documents/writer-projections/query rejects malformed stored document state", async () => {
  const { created, owner } = await registeredRootDocument();

  await db
    .update(accessManifests)
    .set({
      state: {
        ...created.accessManifest.state,
        linkedContainerIds: "not-linked-container-ids",
      } as KeyingCanonicalJson,
    })
    .where(eq(accessManifests.manifestHash, created.manifestHash));

  expect(
    await queryDocumentProjectionItem(created.id, owner.token),
  ).toMatchObject({
    documentId: created.id,
    failure: expect.objectContaining({ status: 409 }),
  });
});

/** An owner's document linked to its root and to one child container. */
async function linkedChildDocument() {
  const fixture = await rootDocumentWithChild();
  await linkDocumentToChild(fixture);
  return fixture;
}

test("POST /documents/writer-projections/query returns multi-linked container paths", async () => {
  const { child, createdDocument, owner, root } = await linkedChildDocument();

  const writerProjection = await expectServedDocumentProjection(
    createdDocument.id,
    owner.token,
  );
  expect(
    writerProjection.documentManifestHistory?.map(
      (bundle) => bundle.manifestHash,
    ),
  ).toEqual([createdDocument.manifestHash]);
  expect(
    new Map(
      writerProjection.documentManifestContainerPaths?.map((path) => [
        path.at(-1)?.manifestHash,
        path.map((bundle) => bundle.manifestHash),
      ]),
    ),
  ).toEqual(
    new Map([
      [root.bundle.manifestHash, [root.bundle.manifestHash]],
      [
        child.accessManifest.manifestHash,
        [root.bundle.manifestHash, child.accessManifest.manifestHash],
      ],
    ]),
  );
  expect(writerProjection.documentKekTargets.targets).toHaveLength(2);
  const pathsByContainerId = new Map(
    writerProjection.authorizingContainerPaths.map((path) => [
      path.containerId,
      path.path.map((entry) => entry.manifestHash),
    ]),
  );
  expect(pathsByContainerId).toEqual(
    new Map([
      [root.kekState.containerId, [root.bundle.manifestHash]],
      [
        child.containerId,
        [root.bundle.manifestHash, child.accessManifest.manifestHash],
      ],
    ]),
  );
});

test("POST /documents/writer-projections/query serves healthy linked paths and rejects when none remain", async () => {
  const { child, createdDocument, owner, root } = await linkedChildDocument();

  const destinationParent = await createChildContainer({
    parent: root,
    signer: owner,
  });
  const movedChild = await moveContainer({
    destinationParent:
      await accessManifestFromContainerResponse(destinationParent),
    destinationParentKekState:
      await kekStateFromContainerResponse(destinationParent),
    destinationParentPath: [
      root.bundle,
      await accessManifestFromContainerResponse(destinationParent),
    ],
    previous: await accessManifestFromContainerResponse(child),
    previousContainerPath: [
      root.bundle,
      await accessManifestFromContainerResponse(child),
    ],
    previousKekState: await kekStateFromContainerResponse(child),
    signer: owner,
  });
  const movedChildKekId = (await kekStateFromContainerResponse(movedChild))
    .containerKeyEpochId;
  const [storedMovedChildEpoch] = await db
    .select({
      wrappedPredecessorKey: containerKeyEpochs.wrappedPredecessorKey,
    })
    .from(containerKeyEpochs)
    .where(eq(containerKeyEpochs.id, movedChildKekId));
  if (!storedMovedChildEpoch?.wrappedPredecessorKey) {
    throw new Error("Expected moved child predecessor bridge");
  }
  await db
    .update(containerKeyEpochs)
    .set({ wrappedPredecessorKey: "not-base64" })
    .where(eq(containerKeyEpochs.id, movedChildKekId));

  const healthyPathProjection = await expectServedDocumentProjection(
    createdDocument.id,
    owner.token,
  );
  expect(
    healthyPathProjection?.authorizingContainerPaths
      .map((path) => path.containerId)
      .sort(),
  ).toEqual([root.kekState.containerId, child.containerId].sort());

  await db
    .update(containerKeyEpochs)
    .set({
      wrappedPredecessorKey: storedMovedChildEpoch.wrappedPredecessorKey,
    })
    .where(eq(containerKeyEpochs.id, movedChildKekId));

  await db
    .update(containerKeyWraps)
    .set({ recipientKeyFingerprint: "corrupt-fingerprint" })
    .where(eq(containerKeyWraps.containerKeyEpochId, movedChildKekId));

  expect(
    await queryDocumentProjectionItem(createdDocument.id, owner.token),
  ).toEqual({
    documentId: createdDocument.id,
    failure: {
      code: DOCUMENT_PROJECTION_ERROR_CODES.containerConflict,
      error:
        "container key wrap.recipientKeyFingerprint must be a 64-character lowercase hex hash",
      status: 409,
    },
  });
});
