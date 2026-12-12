import { expect, test } from "bun:test";
import { generateKemSeedAndKeyPair } from "@tearleads/crypto";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import {
  createExpiringApiServer,
  SCOPE_RETIREMENTS,
} from "../../../../test/helpers/workflows/expiringApiServer";
import { adoptExistingRemoteDocument } from "./createAdoption";

test.each(SCOPE_RETIREMENTS)(
  "a document adoption read that expires after %s is not renewed or replayed",
  async (change) => {
    const documentId = crypto.randomUUID();
    const { close, execSql } = await createTestExecSql(
      `document-adoption-scope-${change}`,
    );
    const server = createExpiringApiServer({
      method: "POST",
      path: /^\/documents\/writer-projections\/query$/,
    });
    let current = true;
    try {
      const adopted = adoptExistingRemoteDocument({
        apiClient: createMockApiClient({
          getDocumentWriterProjectionResult:
            server.api.getDocumentWriterProjectionResult,
        }),
        documentId,
        execSql,
        expectedContainerId: "adoption-container",
        expectedOrganizationId: "adoption-organization",
        expectedSignerUserId: "adoption-signer",
        resolveProjectionUserKey: async () => null,
        stillCurrent: () => current,
        targetSecretKey: generateKemSeedAndKeyPair().secretKey,
      });
      await server.entered;
      current = false;
      server.retire(change);
      server.release();
      expect(await adopted).toBeNull();
      expect(server.requests).toEqual([
        "POST /documents/writer-projections/query",
      ]);
      expect(server.bodies).toEqual([{ documentIds: [documentId] }]);
      expect(server.renewals.count).toBe(0);
    } finally {
      server.stop();
      close();
    }
  },
  15_000,
);
