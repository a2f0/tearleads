import { expect, spyOn, test } from "bun:test";
import { ApiClient } from "@tearleads/api-client";
import {
  BlobAttachmentService,
  type BlobBytes,
  cacheReferencedPrincipalPolicies,
} from "@tearleads/client-sdk";
import { createTestExecSql, createTestUser } from "@tearleads/test-utils";
import { authenticate } from "../../../test/helpers/authenticate";
import { trustedResolver } from "../../../test/helpers/coldSdkRematerialization";
import { committedDocumentVersionVector } from "../../../test/helpers/committedDocumentVersion";
import {
  buildReciteRequest,
  postRecite,
} from "../../../test/helpers/containerRecite";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { withProjectionHistoryRecovery } from "../../../test/helpers/projectionHistoryRecovery";
import { registerUser } from "../../../test/helpers/registerUser";
import { createSdkRemoteDocument as createRemoteDocument } from "../../../test/helpers/sdkRemoteDocuments";
import { routeApp } from "../../routeApp";

function createRouteFetchMock(origin: string) {
  const originalFetch = globalThis.fetch;
  const fetchHandler = (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const url = input instanceof Request ? input.url : String(input);
    return url.startsWith(`${origin}/`)
      ? Promise.resolve(
          routeApp.request(
            input instanceof URL ? input.toString() : input,
            init,
          ),
        )
      : originalFetch(input, init);
  };
  return spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(fetchHandler, { preconnect: originalFetch.preconnect }),
  );
}

test("SDK recovers from container recite between staging and bind without re-uploading bytes, and retries stale detach", async () => {
  const alice = createTestUser();
  await registerUser(alice);
  await authenticate(alice);
  const root = await bootstrapRoot(alice);
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;

  const origin = "http://bind-access-state-stale.test";
  const fetchMock = createRouteFetchMock(origin);
  const aliceDb = await createTestExecSql("alice-bind-access-stale");
  const aliceApi = new ApiClient(origin);
  aliceApi.setAuthToken(alice.token);

  const resolveProjectionUserKey = trustedResolver(alice);
  const aliceWarm = withProjectionHistoryRecovery({
    apiClient: aliceApi,
    execSql: aliceDb.execSql,
    resolveTrustedUserIdentity: resolveProjectionUserKey,
    warmer: async (input) =>
      cacheReferencedPrincipalPolicies({
        ...input,
        execSql: aliceDb.execSql,
        currentPolicyReader: aliceApi,
        reportSecurityIncident: async () => undefined,
        resolveTrustedUserIdentity: resolveProjectionUserKey,
      }),
  });
  const author = {
    organizationId,
    signerDeviceId: "alice-device",
    signerKeyFingerprint: alice.fingerprint,
    signerPrivateKey: alice.signing.signingPrivateKey,
    signerUserId: alice.userId,
  };
  const logs: string[] = [];
  const aliceBlobs = new BlobAttachmentService({
    api: aliceApi,
    encapsulationSecretKey: alice.userEncryptionKem.secretKey,
    execSql: aliceDb.execSql,
    log: (message) => logs.push(message),
    reportSecurityIncident: async () => undefined,
  });

  try {
    const doc = await createRemoteDocument({
      apiClient: aliceApi,
      author,
      containerId: root.kekState.containerId,
      execSql: aliceDb.execSql,
      resolveProjectionUserKey,
      targetSecretKey: alice.userEncryptionKem.secretKey,
      warmReferencedPrincipalPolicies: aliceWarm,
    });
    if (!doc?.response) throw new Error("Expected created document");
    const documentId = doc.documentId;

    const initialProjection =
      await aliceApi.getDocumentWriterProjection(documentId);
    if (!initialProjection) throw new Error("Expected writer projection");
    const initialRootBundle =
      initialProjection.authorizingContainerPaths[0]?.path[0];
    if (!initialRootBundle) throw new Error("Expected root manifest bundle");

    let stageInitiations = 0;
    const originalInitiate = aliceApi.initiateMultipartBlobStage.bind(aliceApi);
    aliceApi.initiateMultipartBlobStage = async (...args) => {
      stageInitiations += 1;
      return originalInitiate(...args);
    };

    let staleRetries = 0;
    let recited = false;
    const plaintext = new TextEncoder().encode(
      "household-refrigerator-fixture-bytes",
    ) as BlobBytes;
    const uploaded = await aliceBlobs.uploadDocumentAttachment({
      author,
      bytes: plaintext,
      documentId,
      expectedBindingId: null,
      onAccessStateStaleRetry: () => {
        staleRetries += 1;
      },
      onStageResolved: async () => {
        // Advance the root container manifest head mid-upload (just like adding
        // an admin / reciting after a group policy commit).
        if (recited) return;
        recited = true;
        const reciteBody = await buildReciteRequest({
          path: [root.bundle],
          signer: alice,
        });
        const reciteResponse = await postRecite(
          root.kekState.containerId,
          alice,
          reciteBody,
        );
        expect(reciteResponse.status).toBe(200);
      },
      resolveProjectionUserKey,
      slotId: "photo-1",
      verifiedDocumentVersion: async () =>
        committedDocumentVersionVector(documentId),
      warmReferencedPrincipalPolicies: aliceWarm,
      writerProjection: initialProjection,
    });

    expect(recited).toBe(true);
    expect(uploaded).not.toBeNull();
    if (!uploaded) throw new Error("Expected recovered attachment upload");
    // The completed stage was reused without opening a second multipart stage.
    expect(stageInitiations).toBe(1);
    expect(staleRetries).toBe(1);
    const recitedRootBundle =
      uploaded.writerProjection.authorizingContainerPaths[0]?.path[0];
    if (!recitedRootBundle) throw new Error("Expected recited root bundle");
    expect(recitedRootBundle.manifestHash).not.toBe(
      initialRootBundle.manifestHash,
    );
    expect(logs).toEqual([
      `Documents: blob bind failed document=${documentId} blob=${uploaded.blobId} status=409 code=attachment_access_state_stale carried=false action=retry-projection`,
    ]);

    // Verify committed blob bytes hydrate and decrypt back to original plaintext.
    const bindings = await aliceApi.listDocumentAttachments(documentId, {
      refresh: true,
    });
    expect(bindings).toHaveLength(1);
    const binding = bindings?.[0];
    if (!binding) throw new Error("Expected committed binding");
    const downloaded = await aliceApi.getBlobBytes(binding.blobId);
    if (!downloaded) throw new Error("Expected blob bytes");
    const encryptedBytes = new Uint8Array(
      await new Response(downloaded.encryptedBytes).arrayBuffer(),
    ) as BlobBytes;
    const decrypted = await aliceBlobs.decryptDocumentAttachmentBlob({
      binding,
      encryptedBytes,
      expectedDocumentId: documentId,
      expectedSlotId: "photo-1",
      resolveProjectionUserKey,
      warmReferencedPrincipalPolicies: aliceWarm,
      writerProjection: uploaded.writerProjection,
    });
    expect(decrypted).toEqual(plaintext);

    // Recite the root container again so `uploaded.writerProjection` is stale,
    // and prove detach also recovers via `409 attachment_access_state_stale`.
    const secondReciteBody = await buildReciteRequest({
      path: [recitedRootBundle],
      signer: alice,
    });
    const secondReciteResponse = await postRecite(
      root.kekState.containerId,
      alice,
      secondReciteBody,
    );
    expect(secondReciteResponse.status).toBe(200);

    const detached = await aliceBlobs.detachDocumentAttachment({
      author,
      bindingId: uploaded.bindingId,
      blobId: uploaded.blobId,
      documentId,
      documentVersionVector: await committedDocumentVersionVector(documentId),
      resolveProjectionUserKey,
      slotId: "photo-1",
      warmReferencedPrincipalPolicies: aliceWarm,
      writerProjection: uploaded.writerProjection,
    });
    expect(detached?.response.bindingId).toBe(uploaded.bindingId);
    expect(
      detached?.writerProjection.authorizingContainerPaths[0]?.path[0]
        ?.manifestHash,
    ).not.toBe(recitedRootBundle.manifestHash);
  } finally {
    fetchMock.mockRestore();
    aliceDb.close();
  }
});
