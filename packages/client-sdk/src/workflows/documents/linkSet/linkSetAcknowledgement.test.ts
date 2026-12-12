// Link-set acknowledgements carry hashes only; each tampered hash refuses.
import { expect, test } from "bun:test";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import type {
  DocumentLinkSetMutationResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import { createLinkSetResponseFromRequest } from "../../../../test/helpers/data/documentFixtures";
import { linkLegFixture } from "../../../../test/helpers/workflows/linkSetLegFixture";
import { createRemoteDocumentServiceFixture } from "../../../../test/helpers/workflows/remoteDocumentServiceFixture";

const linkSetAcknowledgementTampers: readonly {
  readonly label: string;
  readonly message: string;
  readonly tamper: (
    response: DocumentLinkSetMutationResponse,
  ) => DocumentLinkSetMutationResponse;
}[] = [
  {
    label: "event hash",
    message: "Document link-set response manifest hash mismatch",
    tamper: (response) => ({ ...response, eventHash: "0".repeat(64) }),
  },
  {
    label: "manifest hash",
    message: "Document link-set response manifest hash mismatch",
    tamper: (response) => ({ ...response, manifestHash: "0".repeat(64) }),
  },
  {
    label: "target hash",
    message: "Document link-set response target hash mismatch",
    tamper: (response) => ({ ...response, targetHash: "0".repeat(64) }),
  },
  {
    label: "content-key epoch",
    message: "Document link-set response content-key epoch mismatch",
    tamper: (response) => ({
      ...response,
      contentKeyEpoch: response.contentKeyEpoch + 1,
    }),
  },
];

for (const { label, message, tamper } of linkSetAcknowledgementTampers) {
  test(`relinkRemoteDocument refuses a link acknowledgement with a tampered ${label}`, async () => {
    const leg = await linkLegFixture("remote-link", "shared-organization");
    const { sibling: siblingProjection, writerProjection } = leg;
    const { close, execSql } = await createTestExecSql(
      "remote-document-link-tampered-ack",
    );

    const primedProjections: DocumentWriterProjectionResponse[] = [];
    try {
      await expect(
        createRemoteDocumentServiceFixture({
          api: createMockApiClient({
            listDocumentAttachments: async () => [],
            getContainerWriterProjection: async (containerId) =>
              containerId === siblingProjection.containerId
                ? siblingProjection
                : null,
            getDocumentWriterProjection: async (documentId) =>
              documentId === writerProjection.documentId
                ? writerProjection
                : null,
            primeDocumentWriterProjection: (_documentId, primed) => {
              primedProjections.push(primed);
            },
            linkDocument: async (documentId, request) =>
              tamper(
                await createLinkSetResponseFromRequest(documentId, request),
              ),
            unlinkDocument: async () => {
              throw new Error("Unexpected unlink call");
            },
          }),
          encapsulationSecretKey: leg.keyPair.secretKey,
          execSql,
        }).relinkRemoteDocument({
          author: leg.author,
          documentId: writerProjection.documentId,
          operation: "link",
          resolveProjectionUserKey: leg.resolveProjectionUserKey,
          targetContainerId: siblingProjection.containerId,
        }),
      ).rejects.toThrow(message);
      expect(primedProjections).toEqual([]);
    } finally {
      close();
    }
  });
}
