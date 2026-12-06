import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import { isDocumentWriterProjectionResponse } from "@tearleads/validators/response";
import { authenticate } from "../../../test/helpers/authenticate";
import { contentKeyEnvelopeFixture } from "../../../test/helpers/contentKeyEnvelope";
import { currentDocumentLinkRows } from "../../../test/helpers/currentDocumentLinks";
import { buildDocumentLinkRequest } from "../../../test/helpers/documentLinkMutation";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  bootstrapRoot,
  createDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../../test/helpers/registerUser";
import { buildSignedDocumentContentKeyBundleArtifacts } from "../../../test/helpers/signedDocumentContentKeyBundleFixture";
import {
  getWriterProjection,
  postDocumentSync,
  shareAndRevokeRoot,
} from "../../../test/helpers/staleBundleHealKit";
import { routeApp } from "../../routeApp";

async function linkedDocumentFixture(input: { readonly committed: boolean }) {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const child = await createChildContainer({ parent: root, signer: owner });
  const createdDocument = await createDocument({ owner, root });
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
  const nextEpoch = linkRequest.contentKeyBundle.contentKeyEpoch + 1;
  const organizationId = String(
    Reflect.get(createdDocument.accessManifest.state, "organizationId"),
  );
  const rotatedArtifacts = await buildSignedDocumentContentKeyBundleArtifacts({
    authorizingManifestHashes: linkRequest.authorizingContainerPathRefs.flatMap(
      (path) => path.map((ref) => ref.manifestHash),
    ),
    contentKeyEpoch: nextEpoch,
    documentId: createdDocument.id,
    linkSetManifestHash: linkRequest.contentKeyBundle.linkSetManifestHash,
    openingContainerManifestHashes: linkRequest.contentKeyBundle.targets.map(
      (target) => target.containerManifestHash,
    ),
    organizationId,
    signer: owner,
  });
  const advancedLink = {
    ...linkRequest,
    contentKeyBundle: {
      ...linkRequest.contentKeyBundle,
      ...rotatedArtifacts,
      contentKeyEpoch: nextEpoch,
    },
  };
  const response = await routeApp.request(
    `/documents/${createdDocument.id}/link`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(advancedLink),
    },
  );
  return { child, createdDocument, response, root };
}

test("a link cannot advance the content-key epoch past committed updates", async () => {
  const { createdDocument, response, root } = await linkedDocumentFixture({
    committed: true,
  });

  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: "Document link cannot rotate the content key",
  });
  const links = await currentDocumentLinkRows(createdDocument.id);
  expect(links.map((link) => link.containerId)).toEqual([
    root.kekState.containerId,
  ]);
});

test("a link cannot advance the content-key epoch even with no committed updates", async () => {
  const { createdDocument, response, root } = await linkedDocumentFixture({
    committed: false,
  });

  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: "Document link cannot rotate the content key",
  });
  const links = await currentDocumentLinkRows(createdDocument.id);
  expect(links.map((link) => link.containerId)).toEqual([
    root.kekState.containerId,
  ]);
});

test("a stale-bundle link rotates the content-key epoch with verified artifacts and refuses carry or unsigned rotation", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const createdDocument = await createDocument({ owner, root });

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

  const currentRootTarget = beforeProjection.documentKekTargets.targets[0];
  if (!currentRootTarget) throw new Error("Expected current root target");
  const linkRequest = await buildDocumentLinkRequest({
    child,
    createdDocument: {
      ...createdDocument,
      contentKeyBundle: {
        ...createdDocument.contentKeyBundle,
        targets: [
          {
            containerId: String(Reflect.get(currentRootTarget, "containerId")),
            containerManifestHash: String(
              Reflect.get(currentRootTarget, "containerManifestHash"),
            ),
            containerKeyEpochId: String(
              Reflect.get(currentRootTarget, "containerKeyEpochId"),
            ),
            containerKeyEpoch: Number(
              Reflect.get(currentRootTarget, "containerKeyEpoch"),
            ),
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
  const linkUrl = `/documents/${createdDocument.id}/link`;
  const postLink = (body: unknown) =>
    routeApp.request(linkUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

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
  const organizationId = String(
    Reflect.get(createdDocument.accessManifest.state, "organizationId"),
  );
  const rotatedArtifacts = await buildSignedDocumentContentKeyBundleArtifacts({
    authorizingManifestHashes: linkRequest.authorizingContainerPathRefs.flatMap(
      (path) => path.map((ref) => ref.manifestHash),
    ),
    contentKeyEpoch: nextEpoch,
    documentId: createdDocument.id,
    linkSetManifestHash: linkRequest.contentKeyBundle.linkSetManifestHash,
    openingContainerManifestHashes: linkRequest.contentKeyBundle.targets.map(
      (target) => target.containerManifestHash,
    ),
    organizationId,
    signer: owner,
  });
  const healedLinkResponse = await postLink({
    ...linkRequest,
    contentKeyBundle: {
      ...linkRequest.contentKeyBundle,
      ...rotatedArtifacts,
      contentKeyEpoch: nextEpoch,
    },
  });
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
