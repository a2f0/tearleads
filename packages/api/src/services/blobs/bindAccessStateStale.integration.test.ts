import { expect, test } from "bun:test";
import { bootstrapOrganizationUsers } from "../../../test/helpers/blobs/integrationFixtures";
import {
  bindRouteBlob,
  buildBindFromProjection,
  buildDetachFromProjection,
  expectDownloadedBlobSha256,
  fetchOnlyAttachment,
  stageRouteBlob,
} from "../../../test/helpers/blobs/pureApiBlobOps";
import {
  buildReciteRequest,
  postRecite,
} from "../../../test/helpers/containers/containerRecite";
import { postJson } from "../../../test/helpers/containers/postJson";
import {
  createPureApiDocument,
  fetchDocumentProjection,
} from "../../../test/helpers/documents/pureApiDocumentOps";

test("blob bind and detach return 409 attachment_access_state_stale after recite and reuse staged bytes on retry", async () => {
  const {
    organizationId,
    owner: alice,
    root,
  } = await bootstrapOrganizationUsers(0);

  const doc = await createPureApiDocument({
    containerId: root.kekState.containerId,
    owner: alice,
  });
  const documentId = doc.documentId;
  const initialProjection = await fetchDocumentProjection(alice, documentId);
  const initialRootBundle =
    initialProjection.authorizingContainerPaths[0]?.path[0];
  if (!initialRootBundle) throw new Error("Expected root manifest bundle");

  // Stage bytes ONCE before container recite.
  const staged = await stageRouteBlob({
    organizationId,
    owner: alice,
  });

  // Advance the root container manifest head mid-upload via recite.
  const reciteResponse = await postRecite(
    root.kekState.containerId,
    alice,
    await buildReciteRequest({
      path: [root.bundle],
      signer: alice,
    }),
  );
  expect(reciteResponse.status).toBe(200);

  // Bind citing the pre-recite projection fails with 409 attachment_access_state_stale.
  const staleBind = await buildBindFromProjection({
    blobId: staged.blobId,
    owner: alice,
    projection: initialProjection,
    slotId: "photo-1",
    stagedBlob: staged,
  });
  const staleBindRes = await postJson({
    path: `/blobs/${staged.blobId}/attachment-bindings`,
    request: staleBind.request,
    token: alice.token,
  });
  expect(staleBindRes.status).toBe(409);
  expect(await staleBindRes.json()).toMatchObject({
    code: "attachment_access_state_stale",
  });

  // Retry bind with fresh projection reusing the exact same completed stage.
  const recitedProjection = await fetchDocumentProjection(alice, documentId);
  const recitedRootBundle =
    recitedProjection.authorizingContainerPaths[0]?.path[0];
  if (!recitedRootBundle) throw new Error("Expected recited root bundle");
  expect(recitedRootBundle.manifestHash).not.toBe(
    initialRootBundle.manifestHash,
  );

  const freshBind = await bindRouteBlob({
    owner: alice,
    projection: recitedProjection,
    slotId: "photo-1",
    staged,
  });
  expect(freshBind.bound.bindingId).toBe(freshBind.binding.bindingId);

  // Verify committed blob bytes are served verbatim.
  const { blobId } = await fetchOnlyAttachment(alice, documentId);
  expect(blobId).toBe(staged.blobId);
  await expectDownloadedBlobSha256(alice, staged);

  // Recite root again so `recitedProjection` is stale, proving detach also
  // returns 409 attachment_access_state_stale and succeeds on fresh retry.
  const secondReciteResponse = await postRecite(
    root.kekState.containerId,
    alice,
    await buildReciteRequest({
      path: [recitedRootBundle as unknown as typeof root.bundle],
      signer: alice,
    }),
  );
  expect(secondReciteResponse.status).toBe(200);

  const { binding } = freshBind;
  const postDetach = async (
    projection: Awaited<ReturnType<typeof fetchDocumentProjection>>,
  ) =>
    postJson({
      path: `/blobs/${staged.blobId}/attachment-bindings/${binding.bindingId}/detach`,
      request: await buildDetachFromProjection({
        binding,
        owner: alice,
        projection,
      }),
      token: alice.token,
    });
  const staleDetachRes = await postDetach(recitedProjection);
  expect(staleDetachRes.status).toBe(409);
  expect(await staleDetachRes.json()).toMatchObject({
    code: "attachment_access_state_stale",
  });

  const latestProjection = await fetchDocumentProjection(alice, documentId);
  expect(
    latestProjection.authorizingContainerPaths[0]?.path[0]?.manifestHash,
  ).not.toBe(recitedRootBundle.manifestHash);
  const detached = await postDetach(latestProjection);
  expect(detached.status).toBe(200);
  expect(await detached.json()).toMatchObject({
    bindingId: binding.bindingId,
  });
});
