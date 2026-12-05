import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { computeDocumentContentKeyTargetHash } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import { isDocumentWriterProjectionResponse } from "@tearleads/validators/response";
import { authenticate } from "../../../test/helpers/authenticate";
import { buildRootContainerRekeyMutation } from "../../../test/helpers/containerRekey";
import { contentKeyEnvelopeFixture } from "../../../test/helpers/contentKeyEnvelope";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import {
  bootstrapRoot,
  createDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../../test/helpers/registerUser";
import {
  decodeServedDocumentProjection,
  queryDocumentWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import { buildSignedDocumentContentKeyBundleArtifacts } from "../../../test/helpers/signedDocumentContentKeyBundleFixture";
import { listDocumentContentWriteDependencyHashes } from "../../access/read/contentWriteDependencies";
import { routeApp } from "../../routeApp";

test("a write retains its advanced linked head independently of the original link citation", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const created = await createDocument({ owner, root });
  const rekey = await buildRootContainerRekeyMutation({
    previous: root,
    signer: owner,
  });
  const target = {
    containerId: rekey.kekState.containerId,
    containerManifestHash: rekey.bundle.manifestHash,
    containerKeyEpochId: rekey.kekState.containerKeyEpochId,
    containerKeyEpoch: rekey.kekState.containerKeyEpoch,
  };
  expect(target.containerManifestHash).not.toBe(root.bundle.manifestHash);
  const organizationId = String(
    Reflect.get(created.accessManifest.state, "organizationId"),
  );
  const rotatedArtifacts = await buildSignedDocumentContentKeyBundleArtifacts({
    authorizingManifestHashes: [rekey.bundle.manifestHash],
    contentKeyEpoch: 2,
    documentId: created.id,
    linkSetManifestHash: created.contentKeyBundle.linkSetManifestHash,
    openingContainerManifestHashes: [rekey.bundle.manifestHash],
    organizationId,
    signer: owner,
  });
  const { request } = await createSignedDocumentSyncRequest({
    checkpoint: true,
    contentKeyCommitment: rotatedArtifacts.contentKeyCommitment,
    created,
    owner,
    root: rekey,
    includeContentKeyBundle: true,
    contentKeyBundle: {
      ...created.contentKeyBundle,
      ...rotatedArtifacts,
      contentKeyEpoch: 2,
      targetHash: await computeDocumentContentKeyTargetHash([target]),
      targets: [
        {
          ...target,
          ...contentKeyEnvelopeFixture("Document", "advanced-root"),
        },
      ],
    },
  });
  const headers = {
    Authorization: `Bearer ${owner.token}`,
    "Content-Type": "application/json",
  };
  const synced = await routeApp.request(`/documents/${created.id}/sync`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ...request,
      containerRekeys: [rekey.request],
      inlineRekeyCommitId: "a".repeat(64),
    }),
  });
  if (synced.status !== 200) throw new Error(await synced.text());
  expect(
    await listDocumentContentWriteDependencyHashes(created.id, db),
  ).toEqual([rekey.bundle.manifestHash]);
  const response = await queryDocumentWriterProjectionRequest(
    created.id,
    owner.token,
  );
  expect(response.status).toBe(200);
  const projection = decodeServedDocumentProjection(await response.json());
  if (!isDocumentWriterProjectionResponse(projection))
    throw new Error("Expected writer projection");
  expect(projection.documentManifest.manifestHash).toBe(created.manifestHash);
  const retained = projection.documentManifestContainerPaths
    .flat()
    .map((bundle) => bundle.manifestHash);
  expect(retained).toContain(root.bundle.manifestHash);
  expect(retained).toContain(rekey.bundle.manifestHash);
});
