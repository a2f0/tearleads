import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import { authenticate } from "../../../test/helpers/authenticate";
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
import { postDocumentSync } from "../../../test/helpers/staleBundleHealKit";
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
