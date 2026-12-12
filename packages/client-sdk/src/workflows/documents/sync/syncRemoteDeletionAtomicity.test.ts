import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { DOCUMENT_NOT_FOUND_ERROR_CODE } from "@tearleads/validators/response";
import {
  createDocumentPurgeProof,
  syncAfterDocumentNotFound,
} from "../../../../test/helpers/workflows/documentPurge";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";
import { verifyDocumentWriterProjection } from "../../../data/keyingProjectionVerification";
import { openPrincipalPolicyBundleReader } from "../../../data/persistence/principalPolicy/principalPolicyBundleRepository";

test("remote deletion cannot commit its purge proof without atomic teardown", async () => {
  const fixture = await createMaterializedSyncFixture();
  const proof = await createDocumentPurgeProof(
    fixture.author,
    fixture.writerProjection,
  );
  const { close, execSql } = await createTestExecSql(
    "remote-deletion-atomic-teardown",
  );

  try {
    await expect(
      syncAfterDocumentNotFound(fixture, execSql, {
        code: DOCUMENT_NOT_FOUND_ERROR_CODE,
        endpoint: "submit",
        getDocumentPurgeProof: async () => proof,
        message: "Document not found",
      }),
    ).rejects.toMatchObject({
      code: "missing_dependency",
      message: "Remote document deletion requires atomic local teardown",
    });

    // A committed terminal checkpoint would reject this live projection.
    await expect(
      verifyDocumentWriterProjection({
        execSql,
        openPrincipalPolicyBundleReader,
        projection: fixture.writerProjection,
        resolveUserKey: fixture.resolveProjectionUserKey,
      }),
    ).resolves.toBeDefined();
  } finally {
    close();
  }
});
