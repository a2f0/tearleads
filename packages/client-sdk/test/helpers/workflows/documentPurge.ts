import { type AccessEvent, computeAccessEventHash } from "@tearleads/crypto";
import {
  createMockApiClient,
  createMockRequestFailure,
} from "@tearleads/test-utils";
import type { DocumentPurgeProofResponse } from "@tearleads/validators/response";
import type { DocumentSyncApi } from "../../../src/data/documents/shared/sync/documentSyncTypes";
import type { ExecSql } from "../../../src/data/sqlite/sqlSchema";
import { buildDocumentPurgeRequest } from "../../../src/workflows/documents/purge";
import { createPendingUpdateRecord } from "../data/documentFixtures";
import { syncRemoteDocumentWithoutImportValidationForTest as syncRemoteDocument } from "./documentSync";
import type { createMaterializedSyncFixture } from "./materializedSyncFixture";

type MaterializedSyncFixture = Awaited<
  ReturnType<typeof createMaterializedSyncFixture>
>;

export async function createDocumentPurgeProof(
  author: MaterializedSyncFixture["author"],
  writerProjection: MaterializedSyncFixture["writerProjection"],
): Promise<DocumentPurgeProofResponse> {
  const request = await buildDocumentPurgeRequest({
    author,
    writerProjection,
  });
  const event = request.event as unknown as AccessEvent;
  const authorizingPath = writerProjection.authorizingContainerPaths[0]?.path;
  if (!authorizingPath) throw new Error("Expected authorizing path");

  return {
    authorizingContainerPath: authorizingPath,
    documentContainerManifestHistory:
      writerProjection.documentContainerManifestHistory,
    documentId: writerProjection.documentId,
    documentManifest: writerProjection.documentManifest,
    documentManifestContainerPaths:
      writerProjection.documentManifestContainerPaths,
    documentManifestPredecessors: [],
    purgeEvent: {
      body: request.body,
      event: request.event,
      eventHash: await computeAccessEventHash(event),
    },
    purgedAt: "2026-08-26T12:00:00.000Z",
    policyEvidence: writerProjection.policyEvidence,
  };
}

/**
 * Syncs the fixture's document while the server answers 404 from the submit
 * or the writer-projection fetch; every other sync call is unexpected. Only
 * a submit sync carries the fixture's writer projection.
 */
export function syncAfterDocumentNotFound(
  fixture: MaterializedSyncFixture,
  execSql: ExecSql,
  notFound: {
    code?: string;
    endpoint: "projection" | "submit";
    getDocumentPurgeProof?: DocumentSyncApi["getDocumentPurgeProof"];
    message: string;
    report?: () => void;
  },
  overrides: Partial<Parameters<typeof syncRemoteDocument>[0]> = {},
) {
  const { code, endpoint, getDocumentPurgeProof, message, report } = notFound;
  const failure = createMockRequestFailure({
    ...(code === undefined ? {} : { code }),
    message,
    method: endpoint === "submit" ? "POST" : "GET",
    ...(report ? { report } : {}),
    status: 404,
  });
  return syncRemoteDocument({
    apiClient: createMockApiClient({
      ...(getDocumentPurgeProof ? { getDocumentPurgeProof } : {}),
      ...(endpoint === "submit"
        ? {
            getDocumentWriterProjection: async () => {
              throw new Error("Unexpected writer projection fetch");
            },
            syncDocument: async () => {
              throw new Error("Expected syncDocumentResult failure");
            },
            syncDocumentResult: async () => failure,
          }
        : {
            getDocumentWriterProjection: async () => {
              throw new Error("Expected getDocumentWriterProjectionResult");
            },
            getDocumentWriterProjectionResult: async () => failure,
            syncDocument: async () => {
              throw new Error("Unexpected syncDocument call");
            },
          }),
    }),
    author: fixture.author,
    documentId: fixture.writerProjection.documentId,
    execSql,
    localVersionVector: null,
    pendingUpdates: [createPendingUpdateRecord()],
    resolveProjectionUserKey: fixture.resolveProjectionUserKey,
    resolveWriterPublicKey: async () => null,
    targetSecretKey: fixture.secretKey,
    ...(endpoint === "submit"
      ? { writerProjection: fixture.writerProjection }
      : {}),
    ...overrides,
  });
}
