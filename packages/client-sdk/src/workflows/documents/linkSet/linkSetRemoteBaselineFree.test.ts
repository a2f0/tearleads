import { expect, test } from "bun:test";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import type { DocumentLinkSetMutationRequest } from "@tearleads/validators/request";
import { createLinkSetResponseFromRequest } from "../../../../test/helpers/data/documentFixtures";
import {
  linkedWriterProjection,
  linkLegFixture,
} from "../../../../test/helpers/workflows/linkSetLegFixture";
import { createRemoteDocumentServiceFixture } from "../../../../test/helpers/workflows/remoteDocumentServiceFixture";

test("relinkRemoteDocument supports baseline-free unlink with signed DEK bridge and keyring", async () => {
  const leg = await linkLegFixture("baseline-free-unlink", "author");
  const { projection, sibling: siblingProjection } = leg;
  const linkedProjection = await linkedWriterProjection(leg);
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
        getDocumentWriterProjection: async () => linkedProjection,
        primeDocumentWriterProjection: () => {},
        unlinkDocument: async (documentId, request) => {
          submittedRequests.push(request);
          return createLinkSetResponseFromRequest(
            documentId,
            request,
            linkedProjection.contentKeyBundle,
          );
        },
      }),
      encapsulationSecretKey: leg.keyPair.secretKey,
      execSql,
    }).relinkRemoteDocument({
      author: leg.author,
      documentId: linkedProjection.documentId,
      operation: "unlink",
      resolveProjectionUserKey: leg.resolveProjectionUserKey,
      targetContainerId: siblingProjection.containerId,
    });

    expect(unlinked?.contentKeyRotated).toBe(true);
    expect(submittedRequests).toHaveLength(1);
    expect(submittedRequests[0]?.contentKeyBundle.contentKeyEpoch).toBe(2);
    expect(submittedRequests[0]?.contentKeyBundle.signedBundle).toBeDefined();
    expect(
      submittedRequests[0]?.contentKeyBundle.predecessorBridge,
    ).toBeDefined();
    expect(submittedRequests[0]?.contentKeyBundle.sealedKeyring).toBeDefined();
  } finally {
    close();
  }
});
