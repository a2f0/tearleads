import { expect, test } from "bun:test";
import {
  createMockApiClient,
  createMockRequestFailure,
  createTestExecSql,
} from "@tearleads/test-utils";
import { DOCUMENT_NOT_FOUND_ERROR_CODE } from "@tearleads/validators/response";
import { createPendingUpdateRecord } from "../../../../test/helpers/data/documentFixtures";
import { createDocumentPurgeProof } from "../../../../test/helpers/workflows/documentPurge";
import { syncRemoteDocumentWithoutImportValidationForTest as syncRemoteDocument } from "../../../../test/helpers/workflows/documentSync";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";

test("purge proof for the same document id in another organization fails closed", async () => {
  const local = await createMaterializedSyncFixture();
  const foreign = await createMaterializedSyncFixture({
    documentId: local.writerProjection.documentId,
    organizationId: "organization-2",
    userId: "foreign-user",
  });
  const foreignProof = await createDocumentPurgeProof(
    foreign.author,
    foreign.writerProjection,
  );
  const deletedDocumentIds: string[] = [];
  let proofFetches = 0;
  const { close, execSql } = await createTestExecSql(
    "cross-organization-document-purge",
  );

  try {
    await expect(
      syncRemoteDocument({
        apiClient: createMockApiClient({
          getDocumentPurgeProof: async () => {
            proofFetches += 1;
            return foreignProof;
          },
          getDocumentWriterProjection: async () => {
            throw new Error("Unexpected writer projection fetch");
          },
          syncDocument: async () => {
            throw new Error("Expected syncDocumentResult failure");
          },
          syncDocumentResult: async () =>
            createMockRequestFailure({
              code: DOCUMENT_NOT_FOUND_ERROR_CODE,
              message: "Document not found",
              status: 404,
            }),
        }),
        author: local.author,
        documentId: local.writerProjection.documentId,
        execSql,
        localVersionVector: null,
        onRemoteDocumentDeleted: ({ documentId }) => {
          deletedDocumentIds.push(documentId);
        },
        pendingUpdates: [createPendingUpdateRecord()],
        resolveProjectionUserKey: Object.assign(
          async (userId: string) =>
            (await local.resolveProjectionUserKey(userId)) ??
            foreign.resolveProjectionUserKey(userId),
          {
            userDeviceChain: async (
              identity: Parameters<
                NonNullable<
                  typeof local.resolveProjectionUserKey.userDeviceChain
                >
              >[0],
            ) =>
              (await local.resolveProjectionUserKey.userDeviceChain?.(
                identity,
              )) ??
              (await foreign.resolveProjectionUserKey.userDeviceChain?.(
                identity,
              )) ??
              null,
          },
        ),
        resolveWriterPublicKey: async () => null,
        targetSecretKey: local.secretKey,
        writerProjection: local.writerProjection,
      }),
    ).rejects.toMatchObject({ code: "object_mismatch" });

    expect(proofFetches).toBe(1);
    expect(deletedDocumentIds).toEqual([]);
  } finally {
    close();
  }
});
