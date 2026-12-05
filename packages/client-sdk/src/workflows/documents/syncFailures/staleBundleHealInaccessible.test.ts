import { expect, test } from "bun:test";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import { createPendingUpdateRecord } from "../../../../test/helpers/data/documentResponseFixtures";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";
import { ContainerKekRepairInaccessibleError } from "../../../data/documents/shared/containerKek/containerKekCurrency";
import { verifiedDocumentWrapTargets } from "../../../data/documents/shared/projection";
import { normalizeDocumentKekTargetResponse } from "../../../data/documents/shared/readers";
import { emptyDocumentSyncImportVerdicts } from "../../../data/documents/shared/sync/documentUpdateVerdict";
import { ProjectionDependencyUnavailableError } from "../../../data/shared/dependencyUnavailable";
import { planDocumentSyncAttempt } from "../sync/syncAttemptPlanning";
import { DOCUMENT_SYNC_TRACE_PATTERN } from "../sync/syncTrace";
import { retrySyncPlan } from "./index";
import { shouldRetrySyncWithFreshWriterProjection } from "./syncFailureClassification";

test("missing linked container path fails closed, and stale inaccessible linked path refreshes once then parks", async () => {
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

    // Omitting a linked container from both authorizingContainerPaths and
    // linkedContainerPublicPaths (e.g. a cached read-only projection after
    // write promotion) throws ProjectionDependencyUnavailableError so sync
    // refreshes once and fails closed if still absent.
    let missingPathError: unknown;
    try {
      verifiedDocumentWrapTargets({
        linkedContainerIds,
        serverTargets,
        writerProjection: fixture.writerProjection,
      });
    } catch (error) {
      missingPathError = error;
    }
    expect(missingPathError).toBeInstanceOf(
      ProjectionDependencyUnavailableError,
    );
    expect(shouldRetrySyncWithFreshWriterProjection(missingPathError)).toBe(
      true,
    );

    // A stale co-linked container path detected via public manifests raises
    // ContainerKekRepairInaccessibleError: retried once, then parked cleanly.
    const staleInaccessible = new ContainerKekRepairInaccessibleError(
      missingContainerId,
    );
    expect(shouldRetrySyncWithFreshWriterProjection(staleInaccessible)).toBe(
      true,
    );

    let evictions = 0;
    let reads = 0;
    let builds = 0;
    const terminalFailures: { code?: string | undefined; message: string }[] =
      [];
    const abandonedReasons: string[] = [];
    const traces: string[] = [];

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
          throw staleInaccessible;
        },
        documentId: fixture.writerProjection.documentId,
        writerProjection: fixture.writerProjection,
      }),
    ).rejects.toBeInstanceOf(ContainerKekRepairInaccessibleError);
    expect(evictions).toBe(1);
    expect(reads).toBe(1);
    expect(builds).toBe(2);

    const staleProjection = {
      ...fixture.writerProjection,
      contentKeyBundleStale: true as const,
    };

    // Case 1: Peer repaired the co-linked container between attempts -> refetch recovers cleanly.
    const healed = await planDocumentSyncAttempt({
      failureBlocksQueuedWrites: true,
      pendingUpdates: [createPendingUpdateRecord()],
      sync: {
        apiClient: createMockApiClient({
          evictDocumentWriterProjection: () => undefined,
          getDocumentWriterProjection: async () => fixture.writerProjection,
        }),
        author: fixture.author,
        buildContainerRekeys: async (projection) => {
          if (projection.contentKeyBundleStale) {
            throw staleInaccessible;
          }
          return [];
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

    // Case 2: Co-linked container remains stale after refetch -> abandons cleanly with terminal failure.
    const planned = await planDocumentSyncAttempt({
      failureBlocksQueuedWrites: true,
      pendingUpdates: [createPendingUpdateRecord()],
      sync: {
        apiClient: createMockApiClient({
          evictDocumentWriterProjection: () => undefined,
          getDocumentWriterProjection: async () => staleProjection,
        }),
        author: fixture.author,
        buildContainerRekeys: async (projection) => {
          if (projection.contentKeyBundleStale) {
            throw staleInaccessible;
          }
          return [];
        },
        documentId: fixture.writerProjection.documentId,
        execSql: database.execSql,
        localVersionVector: null,
        onSyncAbandoned: (reason) => {
          abandonedReasons.push(reason);
        },
        onSyncTrace: (line) => {
          traces.push(line);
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
      "document_ancestor_repair_inaccessible",
    );
    expect(abandonedReasons).toEqual(["inaccessible"]);
    expect(traces.length).toBeGreaterThan(0);
    for (const line of traces) {
      expect(DOCUMENT_SYNC_TRACE_PATTERN.test(line)).toBe(true);
    }
  } finally {
    database.close();
  }
});
