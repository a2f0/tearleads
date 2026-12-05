import { expect, spyOn, test } from "bun:test";
import { ApiClient } from "@tearleads/api-client";
import {
  BlobAttachmentService,
  ContainerMutationService,
  cacheReferencedPrincipalPolicies,
  unwrapContainerKekPath,
} from "@tearleads/client-sdk";
import {
  computeAccessManifestHash,
  computeBlobContentKeyTargetHash,
  computeDocumentContentKeyTargetHash,
  deriveContainerKekWrappingPublicKey,
  deriveDocumentLinkSetManifest,
  readKeyingCanonicalJson,
  type VerifiedDocumentLinkSetManifest,
  wrapContentKeyToContainerPublicKey,
} from "@tearleads/crypto";
import { createTestExecSql, createTestUser } from "@tearleads/test-utils";
import { authenticate } from "../../../test/helpers/authenticate";
import { trustedResolver } from "../../../test/helpers/coldSdkRematerialization";
import { committedDocumentVersionVector } from "../../../test/helpers/committedDocumentVersion";
import {
  buildReciteRequest,
  postRecite,
} from "../../../test/helpers/containerRecite";
import { documentFixtureFromWriterProjection } from "../../../test/helpers/documentAcknowledgementFixture";
import { buildDocumentLinkRequest } from "../../../test/helpers/documentLinkMutation";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
  bootstrapRoot,
  createSignedAccessEvent,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { addOrganizationMember } from "../../../test/helpers/organizationMembership";
import { withProjectionHistoryRecovery } from "../../../test/helpers/projectionHistoryRecovery";
import { registerUser } from "../../../test/helpers/registerUser";
import { createSdkRemoteDocument as createRemoteDocument } from "../../../test/helpers/sdkRemoteDocuments";
import { withStoredContainerMutation } from "../../../test/helpers/storedContainerMutation";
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

test("SDK decrypts multi-container attachment after inaccessible sibling recite + honest relink, and rejects unsigned targets", async () => {
  const alice = createTestUser();
  const bob = createTestUser();
  for (const user of [alice, bob]) {
    await registerUser(user);
    await authenticate(user);
  }
  const root = await bootstrapRoot(alice);
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;
  await addOrganizationMember({ actor: alice, member: bob, organizationId });

  const origin = "http://multi-container-recite.test";
  const fetchMock = createRouteFetchMock(origin);
  const aliceDb = await createTestExecSql("alice-recite-wrap");
  const bobDb = await createTestExecSql("bob-recite-wrap");
  const aliceApi = new ApiClient(origin);
  aliceApi.setAuthToken(alice.token);
  const bobApi = new ApiClient(origin);
  bobApi.setAuthToken(bob.token);

  const resolveProjectionUserKey = trustedResolver(alice, bob);
  const makeWarmer = (apiClient: ApiClient, execSql: typeof aliceDb.execSql) =>
    withProjectionHistoryRecovery({
      apiClient,
      execSql,
      resolveTrustedUserIdentity: resolveProjectionUserKey,
      warmer: async (input) =>
        cacheReferencedPrincipalPolicies({
          ...input,
          execSql,
          currentPolicyReader: apiClient,
          reportSecurityIncident: async () => undefined,
          resolveTrustedUserIdentity: resolveProjectionUserKey,
        }),
    });
  const aliceWarm = makeWarmer(aliceApi, aliceDb.execSql);
  const bobWarm = makeWarmer(bobApi, bobDb.execSql);

  const aliceCommon = {
    apiClient: aliceApi,
    author: {
      organizationId,
      signerDeviceId: "alice-device",
      signerKeyFingerprint: alice.fingerprint,
      signerPrivateKey: alice.signing.signingPrivateKey,
      signerUserId: alice.userId,
    },
    execSql: aliceDb.execSql,
    reportSecurityIncident: async () => undefined,
    resolveProjectionUserKey,
    resolveTrustedUserIdentity: resolveProjectionUserKey,
    targetSecretKey: alice.userEncryptionKem.secretKey,
    warmReferencedPrincipalPolicies: aliceWarm,
  };
  const aliceBlobs = new BlobAttachmentService({
    api: aliceApi,
    encapsulationSecretKey: alice.userEncryptionKem.secretKey,
    execSql: aliceDb.execSql,
    reportSecurityIncident: aliceCommon.reportSecurityIncident,
  });
  const bobBlobs = new BlobAttachmentService({
    api: bobApi,
    encapsulationSecretKey: bob.userEncryptionKem.secretKey,
    execSql: bobDb.execSql,
    reportSecurityIncident: async () => undefined,
  });
  const containers = new ContainerMutationService({
    api: aliceApi,
    encapsulationSecretKey: alice.userEncryptionKem.secretKey,
    execSql: aliceDb.execSql,
    reportSecurityIncident: aliceCommon.reportSecurityIncident,
    resolveTrustedUserIdentity: resolveProjectionUserKey,
  });
  const mutation = {
    author: aliceCommon.author,
    resolveProjectionUserKey,
    warmReferencedPrincipalPolicies: aliceWarm,
  };

  try {
    // Tree: root -> C1 (Alice-only), C2 (Bob write), C3 (Bob write)
    const c1 = await containers.createRemoteContainer({
      ...mutation,
      parentContainerId: root.kekState.containerId,
    });
    const c2Raw = await containers.createRemoteContainer({
      ...mutation,
      parentContainerId: root.kekState.containerId,
    });
    const c3Raw = await containers.createRemoteContainer({
      ...mutation,
      parentContainerId: root.kekState.containerId,
    });
    if (!c1 || !c2Raw || !c3Raw) throw new Error("Expected child containers");
    const c2Id = c2Raw.containerId;
    const c3Id = c3Raw.containerId;
    const c2 = await containers.shareRemoteContainer({
      ...mutation,
      accessLevel: "write",
      containerId: c2Id,
      recipientUserId: bob.userId,
    });
    const c3 = await containers.shareRemoteContainer({
      ...mutation,
      accessLevel: "write",
      containerId: c3Id,
      recipientUserId: bob.userId,
    });
    if (!c2 || !c3) throw new Error("Expected Bob write grants on C2 and C3");

    // 1. Alice creates D1 in C1 and links D1 -> C2.
    const doc = await createRemoteDocument({
      ...aliceCommon,
      containerId: c1.containerId,
    });
    if (!doc?.response) throw new Error("Expected created document");
    const c1Bundle1 = await accessManifestFromContainerResponse(c1.response);
    const c2Bundle = await accessManifestFromContainerResponse(c2.response);
    const c3Bundle = await accessManifestFromContainerResponse(c3.response);
    const c3Kek = await kekStateFromContainerResponse(c3.response);
    const linkToC2Req = await buildDocumentLinkRequest({
      authorizingContainerPath: [root.bundle, c1Bundle1],
      child: await withStoredContainerMutation(c2.response),
      createdDocument: documentFixtureFromWriterProjection(
        doc.response,
        doc.writerProjection,
      ),
      owner: alice,
      root: {
        bundle: c1Bundle1,
        kekState: await kekStateFromContainerResponse(c1.response),
        principalPolicies: root.principalPolicies,
      },
    });
    linkToC2Req.targetContainerPathRefs = [
      {
        containerId: root.kekState.containerId,
        manifestHash: root.bundle.manifestHash,
      },
      { containerId: c2Id, manifestHash: c2Bundle.manifestHash },
    ];
    expect(
      await aliceApi.linkDocument(doc.documentId, linkToC2Req),
    ).not.toBeNull();

    // 2. Alice uploads an encrypted attachment B to D1 (linked to {C1, C2}).
    aliceApi.clearWriterProjectionCaches();
    const plaintext = new Uint8Array([7, 11, 13, 17, 19, 23]);
    const blobContentKey = crypto.getRandomValues(new Uint8Array(32));
    const uploaded = await aliceBlobs.uploadDocumentAttachment({
      ...aliceCommon,
      bytes: plaintext,
      contentKey: blobContentKey,
      documentId: doc.documentId,
      expectedBindingId: null,
      slotId: "shared-file",
      verifiedDocumentVersion: async () =>
        committedDocumentVersionVector(doc.documentId),
    });
    if (!uploaded?.response) throw new Error("Expected uploaded attachment");
    const encrypted = await bobApi.getBlobBytes(uploaded.blobId);
    if (!encrypted) throw new Error("Expected encrypted bytes");
    const encryptedBytes = new Uint8Array(
      await new Response(encrypted.encryptedBytes).arrayBuffer(),
    );

    // 3. Alice recites Alice-only C1: C1_M1 -> C1_M2 (same KEK epoch).
    const reciteRes = await postRecite(
      c1.containerId,
      alice,
      await buildReciteRequest({
        path: [root.bundle, c1Bundle1],
        signer: alice,
      }),
    );
    expect(reciteRes.status).toBe(200);
    const { manifestHead } = (await reciteRes.json()) as {
      manifestHead: { manifestHash: string };
    };
    const c1ManifestHash2 = manifestHead.manifestHash;
    expect(c1ManifestHash2).not.toBe(c1Bundle1.manifestHash);

    // 4. Bob links D1 -> C3, reusing C1's retained wrap under C1_M2 and
    //    wrapping B for C3 using Bob's verified C3 KEK.
    bobApi.clearWriterProjectionCaches();
    const bobProjBefore = await bobApi.getDocumentWriterProjection(
      doc.documentId,
    );
    const bobAttachmentsBefore = await bobApi.listDocumentAttachments(
      doc.documentId,
    );
    const bindingBefore = bobAttachmentsBefore?.[0];
    if (!bobProjBefore || !bindingBefore) {
      throw new Error("Expected Bob projection and attachment before link");
    }
    const c3Proj = await bobApi.getContainerWriterProjection(c3Id);
    if (!c3Proj) throw new Error("Expected Bob C3 projection");
    const c3Keys = await unwrapContainerKekPath({
      execSql: bobDb.execSql,
      projection: c3Proj,
      resolveProjectionUserKey,
      secretKey: bob.userEncryptionKem.secretKey,
      warmReferencedPrincipalPolicies: bobWarm,
    });
    const c3Key = c3Keys.get(c3Kek.containerKeyEpochId);
    if (!c3Key) throw new Error("Expected C3 KEK");
    const wrappedForC3 = await wrapContentKeyToContainerPublicKey({
      binding: {
        containerId: c3Id,
        containerKeyEpochId: c3Kek.containerKeyEpochId,
        contentKeyEpoch: 1,
        kind: "Blob",
        objectId: uploaded.blobId,
      },
      containerKeyPublicKey: await deriveContainerKekWrappingPublicKey({
        containerId: c3Id,
        keyMaterial: c3Key,
      }),
      contentKey: blobContentKey,
    });
    const prevC1Wrap = bindingBefore.contentKeyBundle.targets.find(
      (t) => t.containerId === c1.containerId,
    );
    const prevC2Wrap = bindingBefore.contentKeyBundle.targets.find(
      (t) => t.containerId === c2Id,
    );
    if (!prevC1Wrap || !prevC2Wrap) throw new Error("Expected C1 & C2 wraps");
    const bobLinkBody = {
      blobRewraps: [
        {
          blobId: uploaded.blobId,
          contentKeyEpoch: 1,
          targets: [
            {
              ...prevC1Wrap,
              containerManifestHash: c1ManifestHash2,
              wrappingMetadata: readKeyingCanonicalJson(
                prevC1Wrap.wrappingMetadata,
                "c1 wrap",
              ),
            },
            {
              ...prevC2Wrap,
              wrappingMetadata: readKeyingCanonicalJson(
                prevC2Wrap.wrappingMetadata,
                "c2 wrap",
              ),
            },
            {
              ...prevC2Wrap,
              containerId: c3Id,
              containerKeyEpoch: c3Kek.containerKeyEpoch,
              containerKeyEpochId: c3Kek.containerKeyEpochId,
              containerManifestHash: c3Bundle.manifestHash,
              ...wrappedForC3,
            },
          ],
        },
      ],
      containerId: c3Id,
      containerManifestHash: c3Bundle.manifestHash,
      eventType: "document.link" as const,
    };
    const prevDocManifest =
      bobProjBefore.documentManifest as unknown as VerifiedDocumentLinkSetManifest;
    const bobLinkEvent = await createSignedAccessEvent({
      body: bobLinkBody,
      dependencyManifestHashes: [
        ...new Set(
          [root.bundle, c2Bundle, c3Bundle].map((b) => b.manifestHash),
        ),
      ],
      objectId: doc.documentId,
      objectKind: "document",
      organizationId,
      previousManifestHash: prevDocManifest.manifestHash,
      signer: bob,
    });
    const nextDocManifest = await deriveDocumentLinkSetManifest({
      documentId: doc.documentId,
      epoch: prevDocManifest.state.epoch + 1,
      eventHash: bobLinkEvent.eventHash,
      linkedContainerIds: [c1.containerId, c2Id, c3Id],
      organizationId,
      previousManifestHash: prevDocManifest.manifestHash,
      version: 1,
    });
    const nextDocManifestHash =
      await computeAccessManifestHash(nextDocManifest);
    const nextDocTargets = [
      ...bobProjBefore.documentKekTargets.targets.map((t) => ({
        containerId: String(Reflect.get(t, "containerId")),
        containerKeyEpoch: Number(Reflect.get(t, "containerKeyEpoch")),
        containerKeyEpochId: String(Reflect.get(t, "containerKeyEpochId")),
        containerManifestHash: String(Reflect.get(t, "containerManifestHash")),
      })),
      {
        containerId: c3Id,
        containerKeyEpoch: c3Kek.containerKeyEpoch,
        containerKeyEpochId: c3Kek.containerKeyEpochId,
        containerManifestHash: c3Bundle.manifestHash,
      },
    ];
    const nextDocTargetHash =
      await computeDocumentContentKeyTargetHash(nextDocTargets);
    const bobC2DocWrap = bobProjBefore.contentKeyBundle.targets.find(
      (t) => t.containerId === c2Id,
    );
    if (!bobC2DocWrap) throw new Error("Expected C2 doc wrap");
    const linkRes = await routeApp.request(
      `/documents/${doc.documentId}/link`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bob.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          authorizingContainerPathRefs: [
            [
              {
                containerId: root.kekState.containerId,
                manifestHash: root.bundle.manifestHash,
              },
              { containerId: c2Id, manifestHash: c2Bundle.manifestHash },
            ],
          ],
          body: bobLinkBody,
          contentKeyBundle: {
            contentKeyCommitment:
              bobProjBefore.contentKeyBundle.contentKeyCommitment,
            contentKeyEpoch: bobProjBefore.contentKeyBundle.contentKeyEpoch,
            linkSetManifestHash: nextDocManifestHash,
            targetHash: nextDocTargetHash,
            targets: [
              ...bobProjBefore.contentKeyBundle.targets.map((t) =>
                t.containerId === c1.containerId
                  ? { ...t, containerManifestHash: c1ManifestHash2 }
                  : t,
              ),
              {
                ...bobC2DocWrap,
                containerId: c3Id,
                containerKeyEpoch: c3Kek.containerKeyEpoch,
                containerKeyEpochId: c3Kek.containerKeyEpochId,
                containerManifestHash: c3Bundle.manifestHash,
              },
            ],
          },
          event: bobLinkEvent.event,
          expectedManifestHash: nextDocManifestHash,
          targetContainerPathRefs: [
            {
              containerId: root.kekState.containerId,
              manifestHash: root.bundle.manifestHash,
            },
            { containerId: c3Id, manifestHash: c3Bundle.manifestHash },
          ],
        }),
      },
    );
    expect(linkRes.status).toBe(200);

    // 5. Bob fetches fresh projection + attachments; C1 stays outside Bob's
    //    authorizing paths (public manifest path only via Option 2B), yet
    //    decryption SUCCEEDS!
    bobApi.clearWriterProjectionCaches();
    const bobProjAfter = await bobApi.getDocumentWriterProjection(
      doc.documentId,
    );
    const bobAttachmentsAfter = await bobApi.listDocumentAttachments(
      doc.documentId,
    );
    const bindingAfter = bobAttachmentsAfter?.[0];
    if (!bobProjAfter || !bindingAfter) {
      throw new Error("Expected Bob projection and attachment after link");
    }
    expect(
      bobProjAfter.authorizingContainerPaths.map((p) => p.containerId),
    ).not.toContain(c1.containerId);
    expect(
      bobProjAfter.linkedContainerPublicPaths?.map(
        (p) => p.path.at(-1)?.manifestHash,
      ),
    ).toContain(c1ManifestHash2);
    expect(
      await bobBlobs.decryptDocumentAttachmentBlob({
        binding: bindingAfter,
        encryptedBytes,
        expectedDocumentId: doc.documentId,
        expectedSlotId: "shared-file",
        resolveProjectionUserKey,
        warmReferencedPrincipalPolicies: bobWarm,
        writerProjection: bobProjAfter,
      }),
    ).toEqual(plaintext);

    // 6. Negative: forging an unsigned manifest hash on C1 in the attachment
    //    bundle MUST reach assertBlobWrapScopeVerified and fail closed!
    const forgedHash = "e".repeat(64);
    const forgedTargets = bindingAfter.contentKeyBundle.targets.map((t) =>
      t.containerId === c1.containerId
        ? { ...t, containerManifestHash: forgedHash }
        : t,
    );
    const forgedTargetHash = await computeBlobContentKeyTargetHash(
      forgedTargets.map(
        ({ wrappedKey: _w, wrappingMetadata: _m, ...target }) => target,
      ),
    );
    const forgedBinding = {
      ...bindingAfter,
      contentKeyBundle: {
        ...bindingAfter.contentKeyBundle,
        targetHash: forgedTargetHash,
        targets: forgedTargets,
      },
    };
    await expect(
      bobBlobs.decryptDocumentAttachmentBlob({
        binding: forgedBinding,
        encryptedBytes,
        expectedDocumentId: doc.documentId,
        expectedSlotId: "shared-file",
        resolveProjectionUserKey,
        warmReferencedPrincipalPolicies: bobWarm,
        writerProjection: bobProjAfter,
      }),
    ).rejects.toThrow("Blob wrapped-target manifest is unavailable");
  } finally {
    fetchMock.mockRestore();
    aliceDb.close();
    bobDb.close();
  }
}, 30_000);
