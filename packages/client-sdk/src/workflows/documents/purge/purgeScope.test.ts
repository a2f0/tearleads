import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { DOCUMENT_NOT_FOUND_ERROR_CODE } from "@tearleads/validators/response";
import {
  createExpiringApiServer,
  SCOPE_RETIREMENTS,
} from "../../../../test/helpers/workflows/expiringApiServer";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";
import { createRemoteDocumentServiceFixture } from "../../../../test/helpers/workflows/remoteDocumentServiceFixture";
import { isProjectionVerificationCancelledError } from "../../../data/keyingProjectionVerification";

const HELD_REQUESTS = {
  "writer-projection read": {
    method: "POST",
    path: () => "/documents/writer-projections/query",
  },
  POST: {
    method: "POST",
    path: (documentId: string) => `/documents/${documentId}/purge`,
  },
  "proof read": {
    method: "GET",
    path: (documentId: string) => `/documents/${documentId}/purge`,
  },
} as const;

for (const [held, request] of Object.entries(HELD_REQUESTS)) {
  test.each(SCOPE_RETIREMENTS)(
    `a purge ${held} that expires after %s is not renewed or replayed`,
    async (change) => {
      const { author, resolveProjectionUserKey, writerProjection } =
        await createMaterializedSyncFixture();
      const { documentId } = writerProjection;
      const { close, execSql } = await createTestExecSql(
        `document-purge-scope-${held}-${change}`,
      );
      const expectedPath = request.path(documentId);
      const server = createExpiringApiServer({
        method: request.method,
        path: new RegExp(`^${expectedPath}$`),
      });
      let current = true;
      let verifiedPurges = 0;
      try {
        const purged = createRemoteDocumentServiceFixture({
          api: {
            getDocumentPurgeProof:
              held === "proof read"
                ? server.api.getDocumentPurgeProof
                : async () => {
                    throw new Error("Only a purged document reads its proof");
                  },
            getDocumentWriterProjectionResult:
              held === "writer-projection read"
                ? server.api.getDocumentWriterProjectionResult
                : async () =>
                    held === "POST"
                      ? { data: writerProjection, ok: true }
                      : {
                          code: DOCUMENT_NOT_FOUND_ERROR_CODE,
                          message: "Document not found",
                          ok: false,
                          report: () => undefined,
                          status: 404,
                        },
            purgeDocument:
              held === "POST"
                ? server.api.purgeDocument
                : async () => {
                    throw new Error("A retired purge must not submit");
                  },
          },
          execSql,
        })
          .purgeRemoteDocument({
            author,
            documentId,
            onVerifiedPurge: async () => {
              verifiedPurges += 1;
            },
            resolveProjectionUserKey,
            stillCurrent: () => current,
          })
          .then(
            () => null,
            (error: unknown) => error,
          );
        await server.entered;
        current = false;
        server.retire(change);
        server.release();
        // Each retired step cancels the pass rather than failing the purge.
        expect(isProjectionVerificationCancelledError(await purged)).toBe(true);
        expect(server.requests).toEqual([`${request.method} ${expectedPath}`]);
        if (held === "writer-projection read") {
          expect(server.bodies).toEqual([{ documentIds: [documentId] }]);
        }
        expect(server.renewals.count).toBe(0);
        expect(verifiedPurges).toBe(0);
      } finally {
        server.stop();
        close();
      }
    },
    15_000,
  );
}

// The subtree scope declines once its own read retires, so a pass retired
// during the pre-submit check must still read as cancelled, not refused.
test.each(SCOPE_RETIREMENTS)(
  "a purge whose pre-submit scope read expires after %s is cancelled",
  async (change) => {
    const { author, resolveProjectionUserKey, writerProjection } =
      await createMaterializedSyncFixture();
    const { documentId } = writerProjection;
    const containerId =
      writerProjection.authorizingContainerPaths[0]?.containerId;
    if (!containerId) throw new Error("Expected authorizing container");
    const { close, execSql } = await createTestExecSql(
      `document-purge-scope-submit-${change}`,
    );
    const server = createExpiringApiServer({
      method: "POST",
      path: /^\/containers\/writer-projections\/query$/,
    });
    let current = true;
    const stillCurrent = () => current;
    let submissions = 0;
    let verifiedPurges = 0;
    try {
      const purged = createRemoteDocumentServiceFixture({
        api: {
          getDocumentPurgeProof: async () => {
            throw new Error("Only a purged document reads its proof");
          },
          getDocumentWriterProjectionResult: async () => ({
            data: writerProjection,
            ok: true,
          }),
          purgeDocument: async () => {
            submissions += 1;
            throw new Error("A retired purge must not submit");
          },
        },
        execSql,
      })
        .purgeRemoteDocument({
          author,
          beforeSubmit: async () =>
            (await server.api.getContainerWriterProjection(containerId, {
              stillCurrent,
            })) !== null,
          documentId,
          onVerifiedPurge: async () => {
            verifiedPurges += 1;
          },
          resolveProjectionUserKey,
          stillCurrent,
        })
        .then(
          () => null,
          (error: unknown) => error,
        );
      await server.entered;
      current = false;
      server.retire(change);
      server.release();
      expect(isProjectionVerificationCancelledError(await purged)).toBe(true);
      expect(server.requests).toEqual([
        "POST /containers/writer-projections/query",
      ]);
      expect(server.bodies).toEqual([{ containerIds: [containerId] }]);
      expect(server.renewals.count).toBe(0);
      expect(submissions).toBe(0);
      expect(verifiedPurges).toBe(0);
    } finally {
      server.stop();
      close();
    }
  },
  15_000,
);
