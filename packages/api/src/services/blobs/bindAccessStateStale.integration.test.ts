import { expect, test } from "bun:test";
import {
  bootstrapOrganizationUsers,
  expectDownloadedBlobSha256,
  withRouteApiClients,
} from "../../../test/helpers/blobs/integrationFixtures";
import {
  buildBindFromProjection,
  buildDetachFromProjection,
  stageRouteBlob,
} from "../../../test/helpers/blobs/pureApiBlobOps";
import { postJson } from "../../../test/helpers/containers/containerMutationRoutes";
import {
  buildReciteRequest,
  postRecite,
} from "../../../test/helpers/containers/containerRecite";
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

  await withRouteApiClients([alice], async ([aliceApi]) => {
    if (!aliceApi) throw new Error("Expected Alice API client");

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
      apiClient: aliceApi,
      organizationId,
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

    const freshBind = await buildBindFromProjection({
      blobId: staged.blobId,
      owner: alice,
      projection: recitedProjection,
      slotId: "photo-1",
      stagedBlob: staged,
    });
    const bound = await aliceApi.bindBlobAttachment(
      staged.blobId,
      freshBind.request,
    );
    expect(bound?.bindingId).toBe(freshBind.binding.bindingId);

    // Verify committed blob bytes are served verbatim.
    const listed = await aliceApi.listDocumentAttachments(documentId, {
      refresh: true,
    });
    expect(listed?.attachments).toHaveLength(1);
    const binding = listed?.attachments[0];
    if (!binding) throw new Error("Expected committed binding");
    await expectDownloadedBlobSha256(aliceApi, binding.blobId, staged.sha256);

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

    const staleDetachReq = await buildDetachFromProjection({
      binding: freshBind.binding,
      owner: alice,
      projection: recitedProjection,
    });
    const staleDetachRes = await postJson({
      path: `/blobs/${staged.blobId}/attachment-bindings/${freshBind.binding.bindingId}/detach`,
      request: staleDetachReq,
      token: alice.token,
    });
    expect(staleDetachRes.status).toBe(409);
    expect(await staleDetachRes.json()).toMatchObject({
      code: "attachment_access_state_stale",
    });

    const latestProjection = await fetchDocumentProjection(alice, documentId);
    expect(
      latestProjection.authorizingContainerPaths[0]?.path[0]?.manifestHash,
    ).not.toBe(recitedRootBundle.manifestHash);
    const freshDetachReq = await buildDetachFromProjection({
      binding: freshBind.binding,
      owner: alice,
      projection: latestProjection,
    });
    const detached = await aliceApi.detachBlobAttachment(
      staged.blobId,
      freshBind.binding.bindingId,
      freshDetachReq,
    );
    expect(detached?.bindingId).toBe(freshBind.binding.bindingId);
  });
});
