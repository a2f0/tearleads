import { expect, test } from "bun:test";
import { readKeyingCanonicalJson } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  bindForTest,
  buildBind,
  stageBlob,
} from "../../../test/helpers/blobAttachmentKit";
import { buildRekeyRequest } from "../../../test/helpers/containerMutationRotations";
import { contentKeyEnvelopeFixture } from "../../../test/helpers/contentKeyEnvelope";
import { buildDocumentLinkRequest } from "../../../test/helpers/documentLinkMutation";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  createDocument,
  kekStateFromContainerResponse,
  type StoredRootFixture,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../../test/helpers/registerUser";
import { withStoredContainerMutation } from "../../../test/helpers/storedContainerMutation";
import { routeApp } from "../../routeApp";

async function postAuthedJson(
  path: string,
  signer: ReturnType<typeof createTestUser>,
  body: unknown,
) {
  return routeApp.request(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${signer.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

test("own-document container with stale parent KEK edge is still refused on bind and link", async () => {
  const alice = createTestUser();
  await registerUser(alice);
  await authenticate(alice);

  const root = await bootstrapRoot(alice);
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
  const otherBundle = await accessManifestFromContainerResponse(other);
  const otherKek = await kekStateFromContainerResponse(other);

  const doc = await createDocument({
    containerPath: [root.bundle, parentBundle1, childBundle],
    owner: alice,
    root: childFixture,
  });

  // Bind a blob while parent -> child parent edge is still current.
  const blobId = crypto.randomUUID();
  const initialBind = await buildBind({
    blobId,
    containerPath: [root.bundle, parentBundle1, childBundle],
    document: doc,
    owner: alice,
    root: childFixture,
    stagedBlob: await stageBlob(alice, blobId),
  });
  await bindForTest({ blobId, owner: alice, request: initialBind.request });

  // Rekey parent so doc's OWN container `child` now has a stale parent KEK edge.
  const rekeyRes = await postAuthedJson(
    `/containers/${parentRaw.containerId}/rekey`,
    alice,
    await buildRekeyRequest({
      parentKekState: root.kekState,
      previous: parentBundle1,
      previousContainerPath: [root.bundle, parentBundle1],
      previousKekState: parentKek1,
      signer: alice,
    }),
  );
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
  const staleBindRes = await postAuthedJson(
    `/blobs/${blobId}/attachment-bindings`,
    alice,
    staleBind.request,
  );
  expect(staleBindRes.status).toBe(409);
  expect(await staleBindRes.text()).toContain(child.containerId);

  // 2. Linking `doc` -> `other` with a blob rewrap while `doc`'s own container
  //    `child` has a stale parent KEK edge MUST be refused (409).
  const initialTarget = initialBind.request.contentKeyBundle.targets[0];
  if (!initialTarget) throw new Error("Expected initial bind target");
  const childTarget = {
    ...initialTarget,
    wrappingMetadata: readKeyingCanonicalJson(
      initialTarget.wrappingMetadata,
      "child wrap",
    ),
  };
  const staleLinkReq = await buildDocumentLinkRequest({
    authorizingContainerPath: [root.bundle, parentBundle2, childBundle],
    blobRewraps: [
      {
        blobId,
        contentKeyEpoch: 1,
        targets: [
          childTarget,
          {
            ...childTarget,
            containerId: other.containerId,
            containerManifestHash: otherBundle.manifestHash,
            containerKeyEpochId: otherKek.containerKeyEpochId,
            containerKeyEpoch: otherKek.containerKeyEpoch,
            wrappedKey: contentKeyEnvelopeFixture("Blob", "other-wrap")
              .wrappedKey,
          },
        ],
      },
    ],
    child: other,
    createdDocument: doc,
    owner: alice,
    root: childFixture,
  });
  const staleLinkRes = await postAuthedJson(
    `/documents/${doc.id}/link`,
    alice,
    staleLinkReq,
  );
  expect(staleLinkRes.status).toBe(409);
  expect(await staleLinkRes.text()).toContain(child.containerId);
}, 30_000);
