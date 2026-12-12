import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { DOCUMENT_NOT_FOUND_ERROR_CODE } from "@tearleads/validators/response";
import {
  createDocumentPurgeProof,
  syncAfterDocumentNotFound,
} from "../../../../test/helpers/workflows/documentPurge";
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
      syncAfterDocumentNotFound(
        local,
        execSql,
        {
          code: DOCUMENT_NOT_FOUND_ERROR_CODE,
          endpoint: "submit",
          getDocumentPurgeProof: async () => {
            proofFetches += 1;
            return foreignProof;
          },
          message: "Document not found",
        },
        {
          onRemoteDocumentDeleted: ({ documentId }) => {
            deletedDocumentIds.push(documentId);
          },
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
        },
      ),
    ).rejects.toMatchObject({ code: "object_mismatch" });

    expect(proofFetches).toBe(1);
    expect(deletedDocumentIds).toEqual([]);
  } finally {
    close();
  }
});
