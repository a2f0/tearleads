import { expect, test } from "bun:test";
import { isDocumentWriterProjectionResponse } from "@tearleads/validators/response";
import {
  getWriterProjection,
  postDocumentSync,
  shareAndRevokeRoot,
} from "../../../../test/helpers/blobs/staleBundleHealKit";
import { contentKeyEnvelopeFixture } from "../../../../test/helpers/contentKeyEnvelope";
import { buildRotatedLinkContentKeyBundle } from "../../../../test/helpers/documents/blobRewrapFixtures";
import { currentDocumentLinkRows } from "../../../../test/helpers/documents/currentDocumentLinks";
import {
  buildDocumentLinkRequest,
  rootDocumentWithChild,
} from "../../../../test/helpers/documents/documentLinkMutation";
import { postDocumentRoute } from "../../../../test/helpers/documents/routeFixtures";
import { createSignedDocumentSyncRequest } from "../../../../test/helpers/documentUpdateRequests";
import { createChildContainer } from "../../../../test/helpers/keyingWriterProjectionChild";
import { registeredRootDocument } from "../../../../test/helpers/keyingWriterProjectionKit";

async function linkedDocumentFixture(input: { readonly committed: boolean }) {
  const { child, createdDocument, owner, root } = await rootDocumentWithChild();
  if (input.committed) {
    const sync = await createSignedDocumentSyncRequest({
      created: createdDocument,
      owner,
      root,
    });
    expect(
      (await postDocumentSync(owner, createdDocument.id, sync.request)).status,
    ).toBe(200);
  }
  const linkRequest = await buildDocumentLinkRequest({
    child,
    createdDocument,
    owner,
    root,
  });
  // A link must not advance the content-key epoch.
  const advancedLink = await buildRotatedLinkContentKeyBundle({
    documentId: createdDocument.id,
    linkRequest,
    nextEpoch: linkRequest.contentKeyBundle.contentKeyEpoch + 1,
    organizationId: String(
      Reflect.get(createdDocument.accessManifest.state, "organizationId"),
    ),
    owner,
  });
  const response = await postDocumentRoute(
    owner.token,
    createdDocument.id,
    "link",
    advancedLink,
  );
  return { child, createdDocument, response, root };
}

async function expectEpochAdvanceRefused(committed: boolean): Promise<void> {
  const { createdDocument, response, root } = await linkedDocumentFixture({
    committed,
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: "Document link cannot rotate the content key",
  });
  const links = await currentDocumentLinkRows(createdDocument.id);
  expect(links.map((link) => link.containerId)).toEqual([
    root.kekState.containerId,
  ]);
}

test("a link cannot advance the content-key epoch past committed updates", async () => {
  await expectEpochAdvanceRefused(true);
});

test("a link cannot advance the content-key epoch even with no committed updates", async () => {
  await expectEpochAdvanceRefused(false);
});

test("a stale-bundle link rotates the content-key epoch with verified artifacts and refuses carry or unsigned rotation", async () => {
  const {
    created: createdDocument,
    owner,
    root,
  } = await registeredRootDocument();

  // Rotate root's KEK via share + revoke so the document's bundle becomes stale.
  const { revokedKek, revokedManifest } = await shareAndRevokeRoot({
    owner,
    root,
  });
  const revokedRoot = {
    ...root,
    bundle: revokedManifest,
    kekState: revokedKek,
  };
  const child = await createChildContainer({
    parent: revokedRoot,
    signer: owner,
  });

  const beforeProjectionRes = await getWriterProjection(
    owner,
    createdDocument.id,
  );
  expect(beforeProjectionRes.response.status).toBe(200);
  const beforeProjection = beforeProjectionRes.projection;
  expect(isDocumentWriterProjectionResponse(beforeProjection)).toBe(true);
  if (!isDocumentWriterProjectionResponse(beforeProjection)) return;
  expect(beforeProjection.contentKeyBundleStale).toBe(true);
  expect(beforeProjection.contentKeyBundle.contentKeyEpoch).toBe(1);

  const linkRequest = await buildDocumentLinkRequest({
    child,
    createdDocument: {
      ...createdDocument,
      contentKeyBundle: {
        ...createdDocument.contentKeyBundle,
        targets: [
          {
            containerId: revokedKek.containerId,
            containerManifestHash: revokedManifest.manifestHash,
            containerKeyEpochId: revokedKek.containerKeyEpochId,
            containerKeyEpoch: revokedKek.containerKeyEpoch,
            ...contentKeyEnvelopeFixture(
              "Document",
              `document-key:${createdDocument.id}:healed-root`,
            ),
          },
        ],
      },
      documentKekTargets: beforeProjection.documentKekTargets,
    },
    owner,
    root: revokedRoot,
  });
  const postLink = (body: unknown) =>
    postDocumentRoute(owner.token, createdDocument.id, "link", body);

  // 1. Trying to carry stale epoch 1 is refused 409.
  const carryResponse = await postLink(linkRequest);
  expect(carryResponse.status).toBe(409);
  expect(await carryResponse.json()).toEqual({
    error:
      "Document content key epoch must rotate after target key material changes",
  });

  // 2. Advancing to epoch 2 without signedBundle is refused 400.
  const nextEpoch = linkRequest.contentKeyBundle.contentKeyEpoch + 1;
  const unsignedRotateResponse = await postLink({
    ...linkRequest,
    contentKeyBundle: {
      ...linkRequest.contentKeyBundle,
      contentKeyEpoch: nextEpoch,
    },
  });
  expect(unsignedRotateResponse.status).toBe(400);

  // 3. Advancing to epoch 2 with verified signedBundle + bridge + keyring heals
  // the stale bundle and commits the link.
  const healedLink = await buildRotatedLinkContentKeyBundle({
    documentId: createdDocument.id,
    linkRequest,
    nextEpoch,
    organizationId: String(
      Reflect.get(createdDocument.accessManifest.state, "organizationId"),
    ),
    owner,
  });
  const healedLinkResponse = await postLink(healedLink);
  expect(healedLinkResponse.status).toBe(200);

  const links = await currentDocumentLinkRows(createdDocument.id);
  expect(links.map((link) => link.containerId).sort()).toEqual(
    [root.kekState.containerId, child.containerId].sort(),
  );

  const afterProjectionRes = await getWriterProjection(
    owner,
    createdDocument.id,
  );
  expect(afterProjectionRes.response.status).toBe(200);
  const afterProjection = afterProjectionRes.projection;
  expect(isDocumentWriterProjectionResponse(afterProjection)).toBe(true);
  if (!isDocumentWriterProjectionResponse(afterProjection)) return;
  expect(afterProjection.contentKeyBundleStale).toBeUndefined();
  expect(afterProjection.contentKeyBundle.contentKeyEpoch).toBe(2);
});
