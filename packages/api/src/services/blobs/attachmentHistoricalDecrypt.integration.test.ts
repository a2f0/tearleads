import { expect, spyOn, test } from "bun:test";
import { ApiClient } from "@tearleads/api-client";
import {
  BlobAttachmentService,
  ContainerMutationService,
  cacheReferencedPrincipalPolicies,
  unwrapContainerKekPath,
} from "@tearleads/client-sdk";

import {
  deriveContainerKekWrappingPublicKey,
  readKeyingCanonicalJson,
  wrapContentKeyToContainerPublicKey,
} from "@tearleads/crypto";
import { createTestExecSql, createTestUser } from "@tearleads/test-utils";
import type { BlobAttachmentBindRequest } from "@tearleads/validators/request";
import {
  type BlobAttachmentBindResponse,
  blobAttachmentSummaryFromStagedBind,
} from "@tearleads/validators/response";
import { authenticate } from "../../../test/helpers/authenticate";
import { trustedResolver } from "../../../test/helpers/coldSdkRematerialization";
import { committedDocumentVersionVector } from "../../../test/helpers/committedDocumentVersion";
import { documentFixtureFromWriterProjection } from "../../../test/helpers/documentAcknowledgementFixture";
import { buildDocumentLinkRequest } from "../../../test/helpers/documentLinkMutation";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
  bootstrapRoot,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { addOrganizationMember } from "../../../test/helpers/organizationMembership";
import { withProjectionHistoryRecovery } from "../../../test/helpers/projectionHistoryRecovery";
import { registerUser } from "../../../test/helpers/registerUser";
import { createSdkRemoteDocument as createRemoteDocument } from "../../../test/helpers/sdkRemoteDocuments";
import { withStoredContainerMutation } from "../../../test/helpers/storedContainerMutation";
import { routeApp } from "../../routeApp";

function stagedUploadBinding(uploaded: {
  readonly request: BlobAttachmentBindRequest;
  readonly response: BlobAttachmentBindResponse;
}) {
  const { stagedBlob } = uploaded.request;
  if (!stagedBlob) throw new Error("Expected a staged upload");
  return blobAttachmentSummaryFromStagedBind(
    { ...uploaded.request, stagedBlob },
    uploaded.response,
  );
}

test("SDK decrypts a historical binding after ancestor head changes and document relinking", async () => {
  const owner = createTestUser();
  const firstReader = createTestUser();
  const secondReader = createTestUser();
  await registerUser(owner);
  await registerUser(firstReader);
  await registerUser(secondReader);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;
  await addOrganizationMember({
    actor: owner,
    member: firstReader,
    organizationId,
  });
  await addOrganizationMember({
    actor: owner,
    member: secondReader,
    organizationId,
  });
  const { close, execSql } = await createTestExecSql(
    "attachment-cited-history",
  );
  const apiClient = new ApiClient("http://attachment-history.test");
  apiClient.setAuthToken(owner.token);
  // Keep the deliberately old descendant heads in this historical-decryption
  // scenario. Optional re-citation can be unavailable without affecting blob
  // correctness; successful background recitation has its own endpoint tests.
  apiClient.reciteContainer = async () => null;
  const originalFetch = globalThis.fetch;
  const fetchHandler = (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const url = input instanceof Request ? input.url : String(input);
    return url.startsWith("http://attachment-history.test/")
      ? Promise.resolve(
          routeApp.request(
            input instanceof URL ? input.toString() : input,
            init,
          ),
        )
      : originalFetch(input, init);
  };
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(fetchHandler, { preconnect: originalFetch.preconnect }),
  );
  const resolveProjectionUserKey = trustedResolver(
    owner,
    firstReader,
    secondReader,
  );
  const warmReferencedPrincipalPolicies = withProjectionHistoryRecovery({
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
  const common = {
    apiClient,
    author: {
      organizationId,
      signerDeviceId: "attachment-history-test",
      signerKeyFingerprint: owner.fingerprint,
      signerPrivateKey: owner.signing.signingPrivateKey,
      signerUserId: owner.userId,
    },
    execSql,
    reportSecurityIncident: async () => undefined,
    resolveProjectionUserKey,
    resolveTrustedUserIdentity: resolveProjectionUserKey,
    targetSecretKey: owner.userEncryptionKem.secretKey,
    warmReferencedPrincipalPolicies,
  };
  const blobs = new BlobAttachmentService({
    api: apiClient,
    encapsulationSecretKey: owner.userEncryptionKem.secretKey,
    execSql,
    reportSecurityIncident: common.reportSecurityIncident,
  });
  const containers = new ContainerMutationService({
    api: apiClient,
    encapsulationSecretKey: owner.userEncryptionKem.secretKey,
    execSql,
    reportSecurityIncident: common.reportSecurityIncident,
    resolveTrustedUserIdentity: common.resolveTrustedUserIdentity,
  });
  const mutation = {
    author: common.author,
    resolveProjectionUserKey,
    warmReferencedPrincipalPolicies,
  };
  try {
    const child = await containers.createRemoteContainer({
      ...mutation,
      // Keep the cached path first when the second path is linked. Both
      // server paths then reuse ancestor history, but only one has a hint.
      containerId: "00000000-0000-4000-8000-000000000001",
      parentContainerId: root.kekState.containerId,
    });
    const other = await containers.createRemoteContainer({
      ...mutation,
      containerId: "00000000-0000-4000-8000-000000000002",
      parentContainerId: root.kekState.containerId,
    });
    if (!child || !other)
      throw new Error("Expected encrypted child containers");
    const document = await createRemoteDocument({
      ...common,
      containerId: child.containerId,
    });
    if (!document?.response) throw new Error("Expected encrypted document");
    const bindAncestor = await containers.shareRemoteContainer({
      ...mutation,
      containerId: root.kekState.containerId,
      recipientUserId: firstReader.userId,
      accessLevel: "read",
    });
    if (!bindAncestor)
      throw new Error(
        `Expected bind-time ancestor rotation: ${JSON.stringify(apiClient.getRequestFailure({ method: "POST", path: `/containers/${root.kekState.containerId}/share` }))}`,
      );
    apiClient.clearWriterProjectionCaches();
    const plaintext = new Uint8Array([3, 1, 4, 1, 5, 9]);
    const blobContentKey = crypto.getRandomValues(new Uint8Array(32));
    const uploaded = await blobs.uploadDocumentAttachment({
      ...common,
      bytes: plaintext,
      contentKey: blobContentKey,
      documentId: document.documentId,
      expectedBindingId: null,
      verifiedDocumentVersion: async () =>
        committedDocumentVersionVector(document.documentId),
      slotId: "preview",
    });
    if (!uploaded?.response) throw new Error("Expected encrypted attachment");
    const encrypted = await apiClient.getBlobBytes(uploaded.blobId);
    if (!encrypted) throw new Error("Expected stored encrypted blob bytes");
    const encryptedBytes = new Uint8Array(
      await new Response(encrypted.encryptedBytes).arrayBuffer(),
    );
    const currentAncestor = await containers.shareRemoteContainer({
      ...mutation,
      containerId: root.kekState.containerId,
      recipientUserId: secondReader.userId,
      accessLevel: "read",
    });
    if (!currentAncestor) throw new Error("Expected current ancestor rotation");
    apiClient.clearWriterProjectionCaches();
    const destination = await apiClient.getContainerWriterProjection(
      other.containerId,
    );
    if (!destination) throw new Error("Expected destination projection");
    const destinationKeys = await unwrapContainerKekPath({
      ...common,
      projection: destination,
      secretKey: owner.userEncryptionKem.secretKey,
    });
    const destinationState = await kekStateFromContainerResponse(
      other.response,
    );
    const destinationKey = destinationKeys.get(
      destinationState.containerKeyEpochId,
    );
    if (!destinationKey) throw new Error("Expected verified destination KEK");
    const wrapped = await wrapContentKeyToContainerPublicKey({
      binding: {
        kind: "Blob",
        objectId: uploaded.blobId,
        contentKeyEpoch: uploaded.request.contentKeyBundle.contentKeyEpoch,
        containerId: other.containerId,
        containerKeyEpochId: destinationState.containerKeyEpochId,
      },
      containerKeyPublicKey: await deriveContainerKekWrappingPublicKey({
        containerId: other.containerId,
        keyMaterial: destinationKey,
      }),
      contentKey: blobContentKey,
    });
    const originalTarget = uploaded.request.contentKeyBundle.targets[0];
    if (!originalTarget) throw new Error("Expected uploaded attachment target");
    const relinked = await apiClient.linkDocument(
      document.documentId,
      await buildDocumentLinkRequest({
        authorizingContainerPath: [
          await accessManifestFromContainerResponse(currentAncestor.response),
          await accessManifestFromContainerResponse(child.response),
        ],
        child: await withStoredContainerMutation(other.response),
        createdDocument: documentFixtureFromWriterProjection(
          document.response,
          document.writerProjection,
        ),
        owner,
        root: {
          bundle: await accessManifestFromContainerResponse(
            currentAncestor.response,
          ),
          kekState: await kekStateFromContainerResponse(
            currentAncestor.response,
          ),
          principalPolicies: root.principalPolicies,
        },
        blobRewraps: [
          {
            blobId: uploaded.blobId,
            contentKeyEpoch: 1,
            targets: [
              {
                ...originalTarget,
                wrappingMetadata: readKeyingCanonicalJson(
                  originalTarget.wrappingMetadata,
                  "attachment wrap",
                ),
              },
              {
                ...originalTarget,
                containerId: other.containerId,
                containerManifestHash: destinationState.accessManifestHash,
                containerKeyEpochId: destinationState.containerKeyEpochId,
                containerKeyEpoch: destinationState.containerKeyEpoch,
                ...wrapped,
              },
            ],
          },
        ],
      }),
    );
    if (!relinked) throw new Error("Expected document relink");
    apiClient.clearWriterProjectionCaches();
    const projection = await apiClient.getDocumentWriterProjection(
      document.documentId,
    );
    if (!projection) throw new Error("Expected served document projection");
    expect(projection.documentManifest.manifestHash).not.toBe(
      uploaded.response.documentManifestHash,
    );
    // Neither document event cites the bind-time head. The served predecessor
    // walk and SDK historical-target index must still make it available.
    for (const bundle of [
      projection.documentManifest,
      ...projection.documentManifestHistory,
    ]) {
      expect(
        Reflect.get(bundle.event.event, "dependencyManifestHashes"),
      ).not.toContain(bindAncestor.plan.manifestHash);
    }
    expect(
      projection.documentContainerManifestHistory.map(
        (head) => head.manifestHash,
      ),
    ).toContain(bindAncestor.plan.manifestHash);
    expect(
      await blobs.decryptDocumentAttachmentBlob({
        binding: stagedUploadBinding(uploaded),
        encryptedBytes,
        expectedDocumentId: document.documentId,
        expectedSlotId: "preview",
        resolveProjectionUserKey,
        writerProjection: projection,
        warmReferencedPrincipalPolicies,
      }),
    ).toEqual(plaintext);
  } finally {
    fetchMock.mockRestore();
    close();
  }
}, 30_000);
