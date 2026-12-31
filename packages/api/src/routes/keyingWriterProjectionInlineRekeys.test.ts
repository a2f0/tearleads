import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { documentInlineRekeyCommits } from "@tearleads/api-shared/schema";
import { isDocumentCreateResponse } from "@tearleads/validators/response";
import { postDocumentSync } from "../../test/helpers/blobs/staleBundleHealKit";
import {
  appendUnexpectedUserWrapToRekey,
  buildRootContainerRekeyMutation,
} from "../../test/helpers/containers/containerRekey";
import { withDocumentMutationArtifacts } from "../../test/helpers/documents/documentAcknowledgementFixture";
import { createSignedDocumentSyncRequest } from "../../test/helpers/documentUpdateRequests";
import {
  registeredRoot,
  registeredRootDocument,
} from "../../test/helpers/keyingWriterProjectionKit";
import { registeredUser } from "../../test/helpers/registerUser";
import {
  expectCurrentContainerKeyEpochId,
  postCreateDocument,
  prepareDocumentCreateWithInlineRootRekeys,
} from "../../test/helpers/routes/writerProjectionFixtures";
import { expectServedContainerProjection } from "../../test/helpers/servedWriterProjection";

async function prepareRootRekeySync(inlineRekeyCommitId: string) {
  const { created, owner, root } = await registeredRootDocument();
  const rekey = await buildRootContainerRekeyMutation({
    previous: root,
    signer: owner,
  });
  const { request } = await createSignedDocumentSyncRequest({
    created,
    owner,
    root,
  });
  request.containerRekeys = [rekey.request];
  request.inlineRekeyCommitId = inlineRekeyCommitId;
  return { created, owner, rekey, request, root };
}

test("POST /documents applies optional container rekeys before target validation", async () => {
  const { owner, root } = await registeredRoot();
  const rootRekey = await buildRootContainerRekeyMutation({
    previous: root,
    signer: owner,
  });
  const request = await prepareDocumentCreateWithInlineRootRekeys({
    owner,
    rekeys: [rootRekey],
    root,
  });

  const response = await postCreateDocument(owner, request);

  expect(response.status).toBe(200);
  const createdBody = await response.json();
  expect(isDocumentCreateResponse(createdBody)).toBe(true);
  // The acknowledgement commits the target set the request wrapped to.
  expect(createdBody.targetHash).toBe(request.contentKeyBundle.targetHash);
  const created = withDocumentMutationArtifacts(request, createdBody);
  expect(created.documentKekTargets.linkedContainerKeyEpochIds).toEqual([
    rootRekey.kekState.containerKeyEpochId,
  ]);

  await expectCurrentContainerKeyEpochId(
    root.kekState.containerId,
    rootRekey.kekState.containerKeyEpochId,
  );

  const projection = await expectServedContainerProjection(
    root.kekState.containerId,
    owner.token,
  );
  expect(
    projection.containerKeks[0]?.containerManifestHistory?.map(
      (entry: { manifestHash: string }) => entry.manifestHash,
    ),
  ).toEqual([root.bundle.manifestHash]);
});

test("POST /documents/:documentId/sync rolls back optional rekeys when write validation fails", async () => {
  const { created, owner, request, root } = await prepareRootRekeySync(
    "a".repeat(64),
  );

  const syncResponse = await postDocumentSync(owner, created.id, request);

  expect(syncResponse.status).toBe(409);
  await expectCurrentContainerKeyEpochId(
    root.kekState.containerId,
    root.kekState.containerKeyEpochId,
  );
});

test("POST /documents/:documentId/sync rejects invalid optional container rekeys", async () => {
  const { created, owner, rekey, request, root } = await prepareRootRekeySync(
    "b".repeat(64),
  );
  appendUnexpectedUserWrapToRekey(rekey.request);

  const syncResponse = await postDocumentSync(owner, created.id, request);

  expect(syncResponse.status).toBe(409);
  expect(await syncResponse.json()).toEqual({
    code: "document_sync_conflict",
    error: "container key wrap is not justified by its manifest",
  });
  await expectCurrentContainerKeyEpochId(
    root.kekState.containerId,
    root.kekState.containerKeyEpochId,
  );
});

test("POST /documents/:documentId/sync authorizes before probing an inline rekey commit", async () => {
  const outsider = await registeredUser();
  const inlineRekeyCommitId = "c".repeat(64);
  const { created, request } = await prepareRootRekeySync(inlineRekeyCommitId);
  await db.insert(documentInlineRekeyCommits).values({
    commitId: inlineRekeyCommitId,
    documentId: created.id,
  });

  const response = await postDocumentSync(outsider, created.id, request);

  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: "Forbidden" });
});
