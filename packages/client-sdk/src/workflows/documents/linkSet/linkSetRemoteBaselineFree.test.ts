import { expect, test } from "bun:test";
import { generateKemSeedAndKeyPair } from "@tearleads/crypto";
import {
  createContainerWriterProjectionFixture,
  createMockApiClient,
  createTestExecSql,
} from "@tearleads/test-utils";
import type { DocumentLinkSetMutationRequest } from "@tearleads/validators/request";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import {
  createAuthor,
  createLinkSetResponseFromRequest,
  createResponse,
  writerProjectionEvidence,
} from "../../../../test/helpers/data/documentFixtures";
import { createTestTrustedUserIdentityResolver } from "../../../../test/helpers/data/trustedUserIdentity";
import { createRemoteDocumentServiceFixture } from "../../../../test/helpers/workflows/remoteDocumentServiceFixture";
import { buildMaterializedDocumentCreatePlan } from "../create";
import { buildMaterializedDocumentLinkSetMutationPlan } from "./index";

test("relinkRemoteDocument supports baseline-free unlink with signed DEK bridge and keyring", async () => {
  const { author, signingPublicKey } = await createAuthor();
  const keyPair = generateKemSeedAndKeyPair();
  const projection = await createContainerWriterProjectionFixture({
    containerId: "baseline-free-unlink-root",
    encapsulationPublicKey: keyPair.publicKey,
    organizationId: author.organizationId,
    signerKeyFingerprint: author.signerKeyFingerprint,
    signerPrivateKey: author.signerPrivateKey,
    userId: author.signerUserId,
  });
  const siblingProjection = await createContainerWriterProjectionFixture({
    containerId: "baseline-free-unlink-sibling",
    encapsulationPublicKey: keyPair.publicKey,
    organizationId: author.organizationId,
    parentProjection: projection,
    signerKeyFingerprint: author.signerKeyFingerprint,
    signerPrivateKey: author.signerPrivateKey,
    userId: author.signerUserId,
  });
  const resolveProjectionUserKey = createTestTrustedUserIdentityResolver({
    encapsulationPublicKey: keyPair.publicKey,
    signingKeyFingerprint: author.signerKeyFingerprint,
    signingPublicKey,
    userId: author.signerUserId,
  });
  const created = await buildMaterializedDocumentCreatePlan({
    author,
    containerProjection: projection,
    documentId: "document-baseline-free-unlink",
    targetSecretKey: keyPair.secretKey,
    trustedLocalProjection: true,
  });
  const createdResponse = createResponse(created.plan);
  const initialWriterProjection: DocumentWriterProjectionResponse = {
    policyEvidence: {
      organization: null,
      organizationPayloads: [],
      groups: [],
    },
    authorizingContainerPaths: [projection],
    contentKeyBundle: createdResponse.contentKeyBundle,
    ...writerProjectionEvidence([projection], []),
    documentId: createdResponse.id,
    documentKekTargets: createdResponse.documentKekTargets,
    documentManifest: createdResponse.accessManifest,
  };
  const linked = await buildMaterializedDocumentLinkSetMutationPlan({
    prepareBlobRewraps: async () => [],
    author,
    operation: "link",
    targetContainerProjection: siblingProjection,
    targetSecretKey: keyPair.secretKey,
    trustedLocalProjection: true,
    writerProjection: initialWriterProjection,
  });
  const linkResponse = await createLinkSetResponseFromRequest(
    initialWriterProjection.documentId,
    linked.plan.request,
    initialWriterProjection.contentKeyBundle,
  );
  const linkedWriterProjection: DocumentWriterProjectionResponse = {
    policyEvidence: {
      organization: null,
      organizationPayloads: [],
      groups: [],
    },
    authorizingContainerPaths: [projection, siblingProjection],
    contentKeyBundle: linkResponse.contentKeyBundle,
    ...writerProjectionEvidence(
      [projection, siblingProjection],
      [initialWriterProjection.documentManifest],
    ),
    documentId: linkResponse.id,
    documentKekTargets: linkResponse.documentKekTargets,
    documentManifest: linkResponse.accessManifest,
  };
  const submittedRequests: DocumentLinkSetMutationRequest[] = [];
  const { close, execSql } = await createTestExecSql("baseline-free-unlink");
  try {
    const unlinked = await createRemoteDocumentServiceFixture({
      api: createMockApiClient({
        listDocumentAttachments: async () => [],
        getContainerWriterProjection: async (containerId) =>
          containerId === siblingProjection.containerId
            ? siblingProjection
            : projection,
        getDocumentWriterProjection: async () => linkedWriterProjection,
        primeDocumentWriterProjection: () => {},
        unlinkDocument: async (documentId, request) => {
          submittedRequests.push(request);
          return createLinkSetResponseFromRequest(
            documentId,
            request,
            linkedWriterProjection.contentKeyBundle,
          );
        },
      }),
      encapsulationSecretKey: keyPair.secretKey,
      execSql,
    }).relinkRemoteDocument({
      author,
      documentId: linkedWriterProjection.documentId,
      operation: "unlink",
      resolveProjectionUserKey,
      targetContainerId: siblingProjection.containerId,
    });

    expect(unlinked?.contentKeyRotated).toBe(true);
    expect(submittedRequests).toHaveLength(1);
    expect(submittedRequests[0]?.contentKeyBundle.contentKeyEpoch).toBe(2);
    expect(submittedRequests[0]?.rotationBaseline).toBeUndefined();
    expect(submittedRequests[0]?.contentKeyBundle.signedBundle).toBeDefined();
    expect(
      submittedRequests[0]?.contentKeyBundle.predecessorBridge,
    ).toBeDefined();
    expect(submittedRequests[0]?.contentKeyBundle.sealedKeyring).toBeDefined();
  } finally {
    close();
  }
});
