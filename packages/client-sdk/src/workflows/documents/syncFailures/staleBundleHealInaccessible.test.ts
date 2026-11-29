import { expect, test } from "bun:test";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import { createPendingUpdateRecord } from "../../../../test/helpers/data/documentResponseFixtures";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";
import {
  DocumentRewrapKekUnavailableError,
  verifiedDocumentWrapTargets,
} from "../../../data/documents/shared/projection";
import { normalizeDocumentKekTargetResponse } from "../../../data/documents/shared/readers";
import { emptyDocumentSyncImportVerdicts } from "../../../data/documents/shared/sync/documentUpdateVerdict";
import { planDocumentSyncAttempt } from "../sync/syncAttemptPlanning";
import { retrySyncPlan } from "./index";
import { shouldRetrySyncWithFreshWriterProjection } from "./syncFailureClassification";

test("inaccessible multi-container stale bundle heal refreshes once and abandons with a terminal failure", async () => {
  const database = await createTestExecSql("stale-bundle-heal-inaccessible");
  try {
    const fixture = await createMaterializedSyncFixture();
    const missingContainerId = crypto.randomUUID();
    const missingEpochId = crypto.randomUUID();
    const serverTargets = [
      ...normalizeDocumentKekTargetResponse(
        fixture.writerProjection.documentKekTargets,
      ),
      {
        containerId: missingContainerId,
        containerKeyEpoch: 1,
        containerKeyEpochId: missingEpochId,
        containerManifestHash: "a".repeat(64),
      },
    ];
    const linkedContainerIds = serverTargets.map((t) => t.containerId);

    let thrown: unknown;
    try {
      verifiedDocumentWrapTargets({
        linkedContainerIds,
        serverTargets,
        writerProjection: fixture.writerProjection,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DocumentRewrapKekUnavailableError);
    expect(shouldRetrySyncWithFreshWriterProjection(thrown)).toBe(true);

    let evictions = 0;
    let reads = 0;
    let builds = 0;
    const terminalFailures: { code?: string | undefined; message: string }[] =
      [];
    const abandonedReasons: string[] = [];

    await expect(
      retrySyncPlan({
        apiClient: createMockApiClient({
          evictDocumentWriterProjection: () => {
            evictions += 1;
          },
          getDocumentWriterProjection: async () => {
            reads += 1;
            return fixture.writerProjection;
          },
        }),
        buildWithProjection: async () => {
          builds += 1;
          throw thrown;
        },
        documentId: fixture.writerProjection.documentId,
        writerProjection: fixture.writerProjection,
      }),
    ).rejects.toBeInstanceOf(DocumentRewrapKekUnavailableError);
    expect(evictions).toBe(1);
    expect(reads).toBe(1);
    expect(builds).toBe(2);

    const staleProjection = {
      ...fixture.writerProjection,
      contentKeyBundleStale: true as const,
    };

    // Case 1: Peer healed the stale bundle between attempts -> refetch recovers cleanly.
    const healed = await planDocumentSyncAttempt({
      failureBlocksQueuedWrites: true,
      pendingUpdates: [createPendingUpdateRecord()],
      sync: {
        apiClient: createMockApiClient({
          evictDocumentWriterProjection: () => undefined,
          getDocumentWriterProjection: async () => fixture.writerProjection,
        }),
        author: fixture.author,
        buildRotationSnapshot: async () => {
          throw thrown;
        },
        documentId: fixture.writerProjection.documentId,
        execSql: database.execSql,
        localVersionVector: null,
        resolveProjectionUserKey: fixture.resolveProjectionUserKey,
        resolveWriterPublicKey: async () => null,
        targetSecretKey: fixture.secretKey,
        validateIncomingUpdates: () => emptyDocumentSyncImportVerdicts(),
      },
      writerProjection: staleProjection,
    });
    expect(healed).not.toBeNull();

    // Case 2: Bundle remains stale after refetch -> abandons cleanly with terminal failure.
    const planned = await planDocumentSyncAttempt({
      failureBlocksQueuedWrites: true,
      pendingUpdates: [createPendingUpdateRecord()],
      sync: {
        apiClient: createMockApiClient({
          evictDocumentWriterProjection: () => undefined,
          getDocumentWriterProjection: async () => staleProjection,
        }),
        author: fixture.author,
        buildRotationSnapshot: async () => {
          throw thrown;
        },
        documentId: fixture.writerProjection.documentId,
        execSql: database.execSql,
        localVersionVector: null,
        onSyncAbandoned: (reason) => {
          abandonedReasons.push(reason);
        },
        onTerminalSubmitFailure: (failure) => {
          terminalFailures.push({
            code: failure.code,
            message: failure.message,
          });
        },
        resolveProjectionUserKey: fixture.resolveProjectionUserKey,
        resolveWriterPublicKey: async () => null,
        targetSecretKey: fixture.secretKey,
        validateIncomingUpdates: () => emptyDocumentSyncImportVerdicts(),
      },
      writerProjection: staleProjection,
    });
    expect(planned).toBeNull();
    expect(terminalFailures).toHaveLength(1);
    expect(terminalFailures[0]?.code).toBe(
      "document_stale_bundle_heal_inaccessible",
    );
    expect(abandonedReasons).toHaveLength(1);
  } finally {
    database.close();
  }
});
