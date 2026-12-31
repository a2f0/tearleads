import { expect, test } from "bun:test";
import { buildBind } from "../../../test/helpers/blobs/blobAttachmentKit";
import { buildRekeyRequest } from "../../../test/helpers/containers/containerMutationRotations";
import { postJson } from "../../../test/helpers/containers/containerMutationRoutes";
import { withStoredContainerMutation } from "../../../test/helpers/containers/storedContainerMutation";
import {
  buildChildBlobWrapTarget,
  stageAndBindDocumentBlob,
} from "../../../test/helpers/documents/blobRewrapFixtures";
import { buildDocumentLinkRequest } from "../../../test/helpers/documents/documentLinkMutation";
import { postDocumentRoute } from "../../../test/helpers/documents/routeFixtures";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  createDocument,
  kekStateFromContainerResponse,
  registeredRoot,
  type StoredRootFixture,
} from "../../../test/helpers/keyingWriterProjectionKit";

test("own-document container with stale parent KEK edge is still refused on bind and link", async () => {
  const { owner: alice, root } = await registeredRoot();
  const parentRaw = await createChildContainer({ parent: root, signer: alice });
  const parentBundle1 = await accessManifestFromContainerResponse(parentRaw);
  const parentKek1 = await kekStateFromContainerResponse(parentRaw);
  const child = await createChildContainer({
    parent: { bundle: parentBundle1, kekState: parentKek1 },
    parentPath: [root.bundle],
    signer: alice,
  });
  const other = await createChildContainer({ parent: root, signer: alice });

  const childBundle = await accessManifestFromContainerResponse(child);
  const childKek = await kekStateFromContainerResponse(child);
  const childFixture: StoredRootFixture = {
    bundle: childBundle,
    kekState: childKek,
    principalPolicies: root.principalPolicies,
  };
  const otherKek = await kekStateFromContainerResponse(other);

  const doc = await createDocument({
    containerPath: [root.bundle, parentBundle1, childBundle],
    owner: alice,
    root: childFixture,
  });

  // Bind a blob while parent -> child parent edge is still current.
  const { blobId, rootTarget: childTarget } = await stageAndBindDocumentBlob({
    containerPath: [root.bundle, parentBundle1, childBundle],
    document: doc,
    owner: alice,
    root: childFixture,
  });

  // Rekey parent so doc's OWN container `child` now has a stale parent KEK edge.
  const rekeyRes = await postJson({
    path: `/containers/${parentRaw.containerId}/rekey`,
    request: await buildRekeyRequest({
      parentKekState: root.kekState,
      previous: parentBundle1,
      previousContainerPath: [root.bundle, parentBundle1],
      previousKekState: parentKek1,
      signer: alice,
    }),
    token: alice.token,
  });
  expect(rekeyRes.status).toBe(200);
  const parentBundle2 = await accessManifestFromContainerResponse(
    await withStoredContainerMutation(await rekeyRes.json()),
  );

  // 1. Re-binding `blobId` into `doc` on a new slot under stale `child` MUST be refused (409).
  const staleBind = await buildBind({
    blobId,
    containerPath: [root.bundle, parentBundle2, childBundle],
    document: doc,
    owner: alice,
    root: childFixture,
    slotId: "stale-own-container-slot",
  });
  const staleBindRes = await postJson({
    path: `/blobs/${blobId}/attachment-bindings`,
    request: staleBind.request,
    token: alice.token,
  });
  expect(staleBindRes.status).toBe(409);
  expect(await staleBindRes.text()).toContain(child.containerId);

  // 2. Linking `doc` -> `other` with a blob rewrap while `doc`'s own container
  //    `child` has a stale parent KEK edge MUST be refused (409).
  const otherTarget = buildChildBlobWrapTarget({
    baseTarget: childTarget,
    child: other,
    childKek: otherKek,
    wrapSeed: "other-wrap",
  });
  const staleLinkReq = await buildDocumentLinkRequest({
    authorizingContainerPath: [root.bundle, parentBundle2, childBundle],
    blobRewraps: [
      {
        blobId,
        contentKeyEpoch: 1,
        targets: [childTarget, otherTarget],
      },
    ],
    child: other,
    createdDocument: doc,
    owner: alice,
    root: childFixture,
  });
  const staleLinkRes = await postDocumentRoute(
    alice.token,
    doc.id,
    "link",
    staleLinkReq,
  );
  expect(staleLinkRes.status).toBe(409);
  expect(await staleLinkRes.text()).toContain(child.containerId);
}, 30_000);
