import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  containerDocumentSyncTombstones,
  containers,
  documents,
  documentUpdates,
} from "@tearleads/api-shared/schema";
import type { DocumentAccessEventBody } from "@tearleads/crypto";
import { computeAccessEventHash } from "@tearleads/crypto";
import type { DocumentLinkSetMutationRequest } from "@tearleads/validators/request";
import { isDocumentLinkSetMutationResponse } from "@tearleads/validators/response";
import { and, eq, inArray } from "drizzle-orm";
import invariant from "invariant";
import { postJson } from "../../test/helpers/containerMutationRoutes";
import { currentDocumentLinkRows } from "../../test/helpers/currentDocumentLinks";
import { CONTENT_KEY_COMMITMENT_FIXTURE } from "../../test/helpers/documentEnvelopeFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
  linkDocumentToChild,
  postDocumentUnlink,
  rootDocumentWithChild,
} from "../../test/helpers/documentLinkMutation";
import { createSignedDocumentSyncRequest } from "../../test/helpers/documentUpdateRequests";
import { createChildContainer } from "../../test/helpers/keyingWriterProjectionChild";
import {
  asVerifiedContainerManifest,
  createSignedAccessEvent,
  registeredRootDocument,
} from "../../test/helpers/keyingWriterProjectionKit";
import { postDocumentSync } from "../../test/helpers/staleBundleHealKit";

test("POST /documents/:documentId/link advances a signed link-set manifest", async () => {
  const fixture = await rootDocumentWithChild();
  const { child, createdDocument, root } = fixture;
  const { linkRequest: request, linkedDocument: linked } =
    await linkDocumentToChild(fixture);

  expect(linked.manifestHash).toBe(request.expectedManifestHash);
  expect(linked.eventHash).toBe(
    await computeAccessEventHash(
      request.event as unknown as Parameters<typeof computeAccessEventHash>[0],
    ),
  );
  expect(linked.targetHash).toBe(request.contentKeyBundle.targetHash);
  expect(request.contentKeyBundle.targets).toHaveLength(2);

  const rows = await currentDocumentLinkRows(createdDocument.id);
  expect(rows.map((row) => row.containerId).sort()).toEqual(
    [root.kekState.containerId, child.containerId].sort(),
  );
});

test("POST /documents/:documentId/link rejects stale previous manifests", async () => {
  const fixture = await rootDocumentWithChild();
  const { createdDocument, owner, root } = fixture;
  await linkDocumentToChild(fixture);

  const nextChild = await createChildContainer({
    parent: root,
    signer: owner,
  });
  const staleResponse = await postJson({
    path: `/documents/${createdDocument.id}/link`,
    request: await buildDocumentLinkRequest({
      child: nextChild,
      createdDocument,
      owner,
      root,
    }),
    token: owner.token,
  });

  expect(staleResponse.status).toBe(409);
  // The server resolves the previous manifest from the current head, so a stale
  // link is rejected at the signed-event chain check (event.previousManifestHash
  // no longer matches the advanced head) rather than the downstream head pin.
  expect(await staleResponse.json()).toEqual({
    error:
      "document access event previous manifest does not match supplied previous manifest",
  });
});

/**
 * An owner's document with one committed update, linked to its root and to
 * one child container: an unlink must now rotate past that update.
 */
async function linkDocumentWithCommittedUpdate() {
  const fixture = await rootDocumentWithChild();
  const { createdDocument, owner, root } = fixture;
  const preRotationSync = await createSignedDocumentSyncRequest({
    created: createdDocument,
    owner,
    root,
  });
  expect(
    (await postDocumentSync(owner, createdDocument.id, preRotationSync.request))
      .status,
  ).toBe(200);
  const { linkedDocument } = await linkDocumentToChild(fixture);

  return { ...fixture, linkedDocument };
}

test("POST /documents/:documentId/unlink rotates with a signed bundle and DEK keyring", async () => {
  const fixture = await linkDocumentWithCommittedUpdate();
  const { createdDocument, linkedDocument, owner } = fixture;

  const unlinkRequest = await buildDocumentUnlinkRequest(fixture);
  // Unsigned rotation is refused even when targets are current.
  const unsignedResponse = await postDocumentUnlink(owner, createdDocument.id, {
    ...unlinkRequest,
    contentKeyBundle: {
      ...unlinkRequest.contentKeyBundle,
      signedBundle: undefined,
    },
  });
  expect(unsignedResponse.status).toBe(400);

  // Unlink succeeds with verified signedBundle + bridge + keyring.
  const unlinkResponse = await postDocumentUnlink(
    owner,
    createdDocument.id,
    unlinkRequest,
  );
  expect(unlinkResponse.status).toBe(200);
  const unlinked = await unlinkResponse.json();
  expect(isDocumentLinkSetMutationResponse(unlinked)).toBe(true);
  expect(unlinked.contentKeyEpoch).toBe(linkedDocument.contentKeyEpoch + 1);
});

test("POST /documents/:documentId/unlink advances a signed link-set manifest", async () => {
  const fixture = await linkDocumentWithCommittedUpdate();
  const { child, createdDocument, linkedDocument, owner, root } = fixture;

  const preUnlinkUpdatedAt = new Date("2026-05-05T00:00:00.000Z");
  await db
    .update(documents)
    .set({ updatedAt: preUnlinkUpdatedAt })
    .where(eq(documents.id, createdDocument.id));
  await db
    .update(containers)
    .set({ updatedAt: preUnlinkUpdatedAt })
    .where(
      inArray(containers.id, [root.kekState.containerId, child.containerId]),
    );

  const unlinkRequest = await buildDocumentUnlinkRequest(fixture);
  const unlinkResponse = await postDocumentUnlink(
    owner,
    createdDocument.id,
    unlinkRequest,
  );

  expect(unlinkResponse.status).toBe(200);
  const unlinked = await unlinkResponse.json();
  expect(isDocumentLinkSetMutationResponse(unlinked)).toBe(true);
  expect(unlinked.manifestHash).toBe(unlinkRequest.expectedManifestHash);
  // The acknowledged target hash commits to the one remaining target.
  expect(unlinked.targetHash).toBe(unlinkRequest.contentKeyBundle.targetHash);
  expect(
    unlinkRequest.contentKeyBundle.targets.map((target) => target.containerId),
  ).toEqual([root.kekState.containerId]);
  expect(unlinked.contentKeyEpoch).toBe(linkedDocument.contentKeyEpoch + 1);

  const rows = await currentDocumentLinkRows(createdDocument.id);
  expect(rows.map((row) => row.containerId)).toEqual([
    root.kekState.containerId,
  ]);

  const [documentRow] = await db
    .select({ updatedAt: documents.updatedAt })
    .from(documents)
    .where(eq(documents.id, createdDocument.id))
    .limit(1);
  const touchedContainerRows = await db
    .select({
      id: containers.id,
      updatedAt: containers.updatedAt,
    })
    .from(containers)
    .where(
      inArray(containers.id, [root.kekState.containerId, child.containerId]),
    );
  const [tombstoneRow] = await db
    .select({
      containerId: containerDocumentSyncTombstones.containerId,
      documentId: containerDocumentSyncTombstones.documentId,
      updatedAt: containerDocumentSyncTombstones.updatedAt,
    })
    .from(containerDocumentSyncTombstones)
    .where(
      and(
        eq(containerDocumentSyncTombstones.containerId, child.containerId),
        eq(containerDocumentSyncTombstones.documentId, createdDocument.id),
      ),
    )
    .limit(1);
  invariant(documentRow, "expected touched document row");
  invariant(tombstoneRow, "expected unlink tombstone row");
  const unlinkUpdatedAt = documentRow.updatedAt.toISOString();
  expect(unlinkUpdatedAt).not.toBe(preUnlinkUpdatedAt.toISOString());
  expect(tombstoneRow.containerId).toBe(child.containerId);
  expect(tombstoneRow.documentId).toBe(createdDocument.id);
  expect(tombstoneRow.updatedAt.getTime()).toBeGreaterThanOrEqual(
    documentRow.updatedAt.getTime(),
  );
  const containerTouchStamp = tombstoneRow.updatedAt.toISOString();
  expect(
    touchedContainerRows.map((row) => [row.id, row.updatedAt.toISOString()]),
  ).toEqual(
    expect.arrayContaining([
      [root.kekState.containerId, containerTouchStamp],
      [child.containerId, containerTouchStamp],
    ]),
  );
});

test("POST /documents/:documentId/unlink accepts an unlink for an empty committed frontier", async () => {
  const fixture = await rootDocumentWithChild();
  const { createdDocument, owner, root } = fixture;
  const { linkedDocument } = await linkDocumentToChild(fixture);

  const unlinkRequest = await buildDocumentUnlinkRequest({
    ...fixture,
    linkedDocument,
  });
  const unlinkResponse = await postDocumentUnlink(
    owner,
    createdDocument.id,
    unlinkRequest,
  );

  expect(unlinkResponse.status).toBe(200);
  const unlinked = await unlinkResponse.json();
  expect(isDocumentLinkSetMutationResponse(unlinked)).toBe(true);
  expect(unlinked.manifestHash).toBe(unlinkRequest.expectedManifestHash);
  expect(unlinked.contentKeyEpoch).toBe(linkedDocument.contentKeyEpoch + 1);

  const rows = await currentDocumentLinkRows(createdDocument.id);
  expect(rows.map((row) => row.containerId)).toEqual([
    root.kekState.containerId,
  ]);

  const updateRows = await db
    .select({ id: documentUpdates.id })
    .from(documentUpdates)
    .where(eq(documentUpdates.documentId, createdDocument.id));
  expect(updateRows).toHaveLength(0);
});

test("POST /documents/:documentId/unlink rejects removing the final signed link", async () => {
  const {
    created: createdDocument,
    owner,
    root,
  } = await registeredRootDocument();
  const body: DocumentAccessEventBody = {
    blobRewraps: [],
    eventType: "document.unlink",
    containerId: root.kekState.containerId,
    containerManifestHash: root.bundle.manifestHash,
  };
  const event = await createSignedAccessEvent({
    body,
    dependencyManifestHashes: [root.bundle.manifestHash],
    objectId: createdDocument.id,
    objectKind: "document",
    organizationId: asVerifiedContainerManifest(root.bundle).state
      .organizationId,
    previousManifestHash: createdDocument.manifestHash,
    signer: owner,
  });
  const rootRef = {
    containerId: root.kekState.containerId,
    manifestHash: root.bundle.manifestHash,
  };
  const request: DocumentLinkSetMutationRequest = {
    event: event.event as unknown as Record<string, unknown>,
    body: body as unknown as Record<string, unknown>,
    expectedManifestHash: createdDocument.manifestHash,
    targetContainerPathRefs: [rootRef],
    authorizingContainerPathRefs: [[rootRef]],
    contentKeyBundle: {
      contentKeyCommitment: CONTENT_KEY_COMMITMENT_FIXTURE,
      contentKeyEpoch: createdDocument.contentKeyEpoch,
      linkSetManifestHash: createdDocument.manifestHash,
      targetHash: createdDocument.targetHash,
      targets: createdDocument.contentKeyBundle.targets,
    },
  };

  const response = await postDocumentUnlink(owner, createdDocument.id, request);

  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: "document.unlink must leave at least one linked container",
  });
});
