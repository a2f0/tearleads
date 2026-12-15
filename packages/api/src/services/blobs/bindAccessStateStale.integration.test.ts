import { expect, test } from "bun:test";
import { ApiClient } from "@tearleads/api-client";
import { createTestUser } from "@tearleads/test-utils";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  buildReciteRequest,
  postRecite,
} from "../../../test/helpers/containerRecite";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
} from "../../../test/helpers/keyingWriterProjectionKit";
import {
  buildBindFromProjection,
  buildDetachFromProjection,
  stageRouteBlob,
} from "../../../test/helpers/pureApiBlobOps";
import {
  createPureApiDocument,
  fetchDocumentProjection,
} from "../../../test/helpers/pureApiDocumentOps";
import { registerUser } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";
import { sha256Hex } from "../../utils/sha256";

test("blob bind and detach return 409 attachment_access_state_stale after recite and reuse staged bytes on retry", async () => {
  const alice = createTestUser();
  await registerUser(alice);
  await authenticate(alice);
  const root = await bootstrapRoot(alice);
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;

  const server = Bun.serve({
    fetch: (request) => routeApp.fetch(request),
    hostname: "127.0.0.1",
    port: 0,
  });
  const aliceApi = new ApiClient(server.url.origin);
  aliceApi.setAuthToken(alice.token);

  try {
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
    const staleBindRes = await routeApp.request(
      `/blobs/${staged.blobId}/attachment-bindings`,
      {
        body: JSON.stringify(staleBind.request),
        headers: {
          Authorization: `Bearer ${alice.token}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      },
    );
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
    const bindings = await aliceApi.listDocumentAttachments(documentId, {
      refresh: true,
    });
    expect(bindings).toHaveLength(1);
    const binding = bindings?.[0];
    if (!binding) throw new Error("Expected committed binding");
    const downloaded = await aliceApi.getBlobBytes(binding.blobId);
    if (!downloaded) throw new Error("Expected blob bytes");
    const downloadedBytes = new Uint8Array(
      await new Response(downloaded.encryptedBytes).arrayBuffer(),
    );
    expect(sha256Hex(downloadedBytes)).toBe(staged.sha256);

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
    const staleDetachRes = await routeApp.request(
      `/blobs/${staged.blobId}/attachment-bindings/${freshBind.binding.bindingId}/detach`,
      {
        body: JSON.stringify(staleDetachReq),
        headers: {
          Authorization: `Bearer ${alice.token}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      },
    );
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
  } finally {
    await server.stop(true);
  }
});
