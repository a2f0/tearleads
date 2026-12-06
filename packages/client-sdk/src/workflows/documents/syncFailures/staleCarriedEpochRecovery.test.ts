import { beforeAll, expect, test } from "bun:test";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import type {
  DocumentContentKeyBundleRequest,
  DocumentSyncRequest,
} from "@tearleads/validators/request";
import {
  DOCUMENT_PROJECTION_ERROR_CODES,
  DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE,
  type DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import { sealContentKeyBundle } from "../../../../test/helpers/data/contentKeyBundleSealing";
import {
  createPendingUpdateRecord,
  writerKeyResolver,
} from "../../../../test/helpers/data/documentFixtures";
import { syncRemoteDocumentWithoutImportValidationForTest as syncRemoteDocument } from "../../../../test/helpers/workflows/documentSync";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";
import type { DocumentSyncPlan } from "../../../data/documents/shared/sync/documentSyncTypes";
import type { DocumentSyncSubmitFailure } from "../../../data/documents/shared/sync/syncSubmitFailure";
import { ensureDocumentTables } from "../../../data/persistence/documents/records";
import { transitionRemoteDocumentSyncAttemptState } from "../sync/syncAttemptState";
import { DOCUMENT_SYNC_TRACE_PATTERN } from "../sync/syncTrace";
import { tryRecoverStaleCarriedEpochRejection } from "./staleCarriedEpochRecovery";

let baseProjection: DocumentWriterProjectionResponse;

beforeAll(async () => {
  const fixture = await createMaterializedSyncFixture();
  baseProjection = fixture.writerProjection;
});

function makeProjection(input: {
  readonly contentKeyBundleStale?: boolean | undefined;
  readonly contentKeyEpoch: number;
}): DocumentWriterProjectionResponse {
  const { contentKeyBundleStale: _prevStale, ...rest } = baseProjection;
  return {
    ...rest,
    contentKeyBundle: {
      ...baseProjection.contentKeyBundle,
      contentKeyEpoch: input.contentKeyEpoch,
    },
    ...(input.contentKeyBundleStale ? { contentKeyBundleStale: true } : {}),
  };
}

function makePlan(input: {
  readonly contentKeyEpoch: number;
  readonly includeSignedBundle?: boolean | undefined;
  readonly omitBundle?: boolean | undefined;
}): Pick<DocumentSyncPlan, "contentKeyEpoch"> & {
  readonly request: Pick<DocumentSyncPlan["request"], "contentKeyBundle">;
} {
  const baseBundle = baseProjection.contentKeyBundle;
  const contentKeyBundle: DocumentContentKeyBundleRequest | undefined =
    input.omitBundle
      ? undefined
      : {
          contentKeyCommitment: baseBundle.contentKeyCommitment,
          contentKeyEpoch: input.contentKeyEpoch,
          linkSetManifestHash: baseBundle.linkSetManifestHash,
          targetHash: baseBundle.targetHash,
          targets: baseBundle.targets,
          ...(input.includeSignedBundle
            ? { signedBundle: baseBundle.signedBundle }
            : {}),
        };
  return {
    contentKeyEpoch: input.contentKeyEpoch,
    request: {
      ...(contentKeyBundle ? { contentKeyBundle } : {}),
    },
  };
}

function makeFailure(
  status: number | null,
  code: string | null = DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE,
): DocumentSyncSubmitFailure {
  return {
    code: code ?? undefined,
    message:
      "Opening a document content-key epoch requires a signed content-key bundle",
    ok: false,
    report: () => undefined,
    status,
  };
}

test("evicts cached projection and retries once when a coded epoch-ahead 400 follows server epoch rewind", async () => {
  for (const [planEpoch, includeSignedBundle, serverEpoch, stale] of [
    [2, false, 1, true],
    [3, false, 1, true],
    [2, false, 1, false],
    [3, true, 1, true],
  ] as const) {
    let evictedApi = 0;
    let evictedStore = 0;
    let fetches = 0;
    const traces: string[] = [];
    const fresh = makeProjection({
      contentKeyBundleStale: stale,
      contentKeyEpoch: serverEpoch,
    });
    const apiClient = createMockApiClient({
      evictDocumentWriterProjection: () => {
        evictedApi += 1;
      },
      getDocumentWriterProjectionResult: async () => {
        fetches += 1;
        return { data: fresh, ok: true };
      },
    });

    const result = await tryRecoverStaleCarriedEpochRejection({
      apiClient,
      attempt: 1,
      canRetryStaleCarriedEpoch: true,
      documentId: baseProjection.documentId,
      failure: makeFailure(400),
      maxAttempts: 3,
      onSyncTrace: (line) => traces.push(line),
      onWriterProjectionEvicted: () => {
        evictedStore += 1;
      },
      plan: makePlan({ contentKeyEpoch: planEpoch, includeSignedBundle }),
    });

    expect(evictedApi).toBe(1);
    expect(evictedStore).toBe(1);
    expect(fetches).toBe(1);
    expect(result).toEqual({
      kind: "retry_with_projection",
      writerProjection: fresh,
    });
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatch(DOCUMENT_SYNC_TRACE_PATTERN);
    expect(traces[0]).toContain(
      `code=${DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE} action=retry`,
    );
  }
});

test("negative controls: uncoded 400s never evict or fetch, and coded 400s never retry unless server epoch actually rewound", async () => {
  // 1. Coded 400 where the fresh server projection is STILL at the expected
  // epoch (whether stale or fresh) -> no rewind, so fail terminally without retrying.
  let fetches = 0;
  let evictedStore = 0;
  const sameEpochApi = createMockApiClient({
    evictDocumentWriterProjection: () => undefined,
    getDocumentWriterProjectionResult: async () => {
      fetches += 1;
      return {
        data: makeProjection({
          contentKeyBundleStale: fetches >= 2,
          contentKeyEpoch: 2,
        }),
        ok: true,
      };
    },
  });
  for (const plan of [
    makePlan({ contentKeyEpoch: 2 }),
    makePlan({ contentKeyEpoch: 2 }),
    makePlan({ contentKeyEpoch: 3, includeSignedBundle: true }),
  ]) {
    expect(
      await tryRecoverStaleCarriedEpochRejection({
        apiClient: sameEpochApi,
        attempt: 1,
        canRetryStaleCarriedEpoch: true,
        documentId: baseProjection.documentId,
        failure: makeFailure(400),
        maxAttempts: 3,
        onWriterProjectionEvicted: () => {
          evictedStore += 1;
        },
        plan,
      }),
    ).toBeNull();
  }
  expect(fetches).toBe(3);
  expect(evictedStore).toBe(0);

  // 2. Uncoded 400, wrong code, epoch 1, epoch-2 opening, read-only (no
  // bundle), non-400, spent budget, or final attempt must neither evict nor fetch.
  let unexpectedOps = 0;
  const noTouchApi = createMockApiClient({
    evictDocumentWriterProjection: () => {
      unexpectedOps += 1;
    },
    getDocumentWriterProjectionResult: async () => {
      unexpectedOps += 1;
      return {
        data: makeProjection({ contentKeyEpoch: 1 }),
        ok: true,
      };
    },
  });

  for (const args of [
    {
      attempt: 1,
      canRetryStaleCarriedEpoch: true,
      failure: makeFailure(400, null),
      plan: makePlan({ contentKeyEpoch: 2 }),
    },
    {
      attempt: 1,
      canRetryStaleCarriedEpoch: true,
      failure: makeFailure(400, "other_error_code"),
      plan: makePlan({ contentKeyEpoch: 2 }),
    },
    {
      attempt: 1,
      canRetryStaleCarriedEpoch: true,
      failure: makeFailure(400),
      plan: makePlan({ contentKeyEpoch: 1 }),
    },
    {
      attempt: 1,
      canRetryStaleCarriedEpoch: true,
      failure: makeFailure(400),
      plan: makePlan({ contentKeyEpoch: 2, includeSignedBundle: true }),
    },
    {
      attempt: 1,
      canRetryStaleCarriedEpoch: true,
      failure: makeFailure(400),
      plan: makePlan({ contentKeyEpoch: 2, omitBundle: true }),
    },
    {
      attempt: 1,
      canRetryStaleCarriedEpoch: true,
      failure: makeFailure(403),
      plan: makePlan({ contentKeyEpoch: 2 }),
    },
    {
      attempt: 1,
      canRetryStaleCarriedEpoch: false,
      failure: makeFailure(400),
      plan: makePlan({ contentKeyEpoch: 2 }),
    },
    {
      attempt: 3,
      canRetryStaleCarriedEpoch: true,
      failure: makeFailure(400),
      plan: makePlan({ contentKeyEpoch: 2 }),
    },
  ]) {
    expect(
      await tryRecoverStaleCarriedEpochRejection({
        apiClient: noTouchApi,
        documentId: baseProjection.documentId,
        maxAttempts: 3,
        onWriterProjectionEvicted: () => {
          unexpectedOps += 1;
        },
        ...args,
      }),
    ).toBeNull();
  }
  expect(unexpectedOps).toBe(0);
});

test("traces projection fetch failure and returns null when fresh projection lookup fails", async () => {
  const traces: string[] = [];
  const apiClient = createMockApiClient({
    evictDocumentWriterProjection: () => undefined,
    getDocumentWriterProjectionResult: async () => ({
      code: DOCUMENT_PROJECTION_ERROR_CODES.contentKeyBundleMissing,
      kind: "http",
      message: "Projection unavailable",
      method: "GET",
      ok: false,
      path: "/documents/doc/writer-projection",
      report: () => undefined,
      status: 409,
      statusText: "Conflict",
    }),
  });

  expect(
    await tryRecoverStaleCarriedEpochRejection({
      apiClient,
      attempt: 1,
      canRetryStaleCarriedEpoch: true,
      documentId: baseProjection.documentId,
      failure: makeFailure(400),
      maxAttempts: 3,
      onSyncTrace: (line) => traces.push(line),
      plan: makePlan({ contentKeyEpoch: 2 }),
    }),
  ).toBeNull();
  expect(traces).toHaveLength(1);
  expect(traces[0]).toMatch(DOCUMENT_SYNC_TRACE_PATTERN);
  expect(traces[0]).toContain(
    `document sync projection failed document=${baseProjection.documentId} status=409 code=${DOCUMENT_PROJECTION_ERROR_CODES.contentKeyBundleMissing}`,
  );
});

test("returns cancelled if stillCurrent expires while fetching fresh projection", async () => {
  let current = true;
  const apiClient = createMockApiClient({
    evictDocumentWriterProjection: () => undefined,
    getDocumentWriterProjectionResult: async () => {
      current = false;
      return {
        data: makeProjection({
          contentKeyBundleStale: true,
          contentKeyEpoch: 1,
        }),
        ok: true,
      };
    },
  });

  expect(
    await tryRecoverStaleCarriedEpochRejection({
      apiClient,
      attempt: 1,
      canRetryStaleCarriedEpoch: true,
      documentId: baseProjection.documentId,
      failure: makeFailure(400),
      maxAttempts: 3,
      plan: makePlan({ contentKeyEpoch: 2 }),
      stillCurrent: () => current,
    }),
  ).toBe("cancelled");
});

test("transitionRemoteDocumentSyncAttemptState spends staleEpochRetry once and never resets it", () => {
  const initial = {
    pendingUpdates: [],
    pullContinuation: undefined,
    recoveryPendingUpdatesById: new Map(),
    reusableWriterProjection: null,
    staleEpochRetry: "available" as const,
  };
  const afterPlainRetry = transitionRemoteDocumentSyncAttemptState(initial, {
    kind: "retry",
    pullContinuation: undefined,
  });
  expect(afterPlainRetry.staleEpochRetry).toBe("available");
  expect(afterPlainRetry.reusableWriterProjection).toBeNull();

  const afterEpochRetry = transitionRemoteDocumentSyncAttemptState(
    afterPlainRetry,
    {
      kind: "retry_with_projection",
      pullContinuation: undefined,
      writerProjection: baseProjection,
    },
  );
  expect(afterEpochRetry.staleEpochRetry).toBe("spent");
  expect(afterEpochRetry.reusableWriterProjection).toBe(baseProjection);

  const afterSubsequentRetry = transitionRemoteDocumentSyncAttemptState(
    afterEpochRetry,
    {
      kind: "retry",
      pullContinuation: undefined,
    },
  );
  expect(afterSubsequentRetry.staleEpochRetry).toBe("spent");
  expect(afterSubsequentRetry.reusableWriterProjection).toBeNull();
});

test("syncRemoteDocument retries once on coded epoch-ahead 400 and stops terminally if the retry also gets coded 400", async () => {
  const { close, execSql } = await createTestExecSql("stale-epoch-retry-loop");
  try {
    await ensureDocumentTables(execSql);
    const fixture = await createMaterializedSyncFixture();
    const epoch2Bundle = await sealContentKeyBundle({
      author: fixture.author,
      bundle: fixture.writerProjection.contentKeyBundle,
      contentKey: fixture.contentKey,
      contentKeyEpoch: 2,
      projection: fixture.projection,
      secretKey: fixture.secretKey,
    });
    const epoch3Bundle = await sealContentKeyBundle({
      author: fixture.author,
      bundle: epoch2Bundle,
      contentKey: fixture.contentKey,
      contentKeyEpoch: 3,
      projection: fixture.projection,
      secretKey: fixture.secretKey,
    });
    const epoch2Projection: DocumentWriterProjectionResponse = {
      ...fixture.writerProjection,
      contentKeyBundle: epoch2Bundle,
    };
    const epoch3Projection: DocumentWriterProjectionResponse = {
      ...fixture.writerProjection,
      contentKeyBundle: epoch3Bundle,
    };

    const submittedRequests: DocumentSyncRequest[] = [];
    let projectionFetches = 0;
    let evictedStore = 0;
    let terminalFailures = 0;

    const synced = await syncRemoteDocument({
      apiClient: createMockApiClient({
        evictDocumentWriterProjection: () => undefined,
        getDocumentWriterProjectionResult: async () => {
          projectionFetches += 1;
          return { data: epoch2Projection, ok: true };
        },
        syncDocument: async () => {
          throw new Error("Expected syncDocumentResult");
        },
        syncDocumentResult: async (_documentId, request) => {
          submittedRequests.push(request);
          return {
            code: DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE,
            kind: "http",
            message:
              "Opening a document content-key epoch requires a signed content-key bundle",
            method: "POST",
            ok: false,
            path: `/documents/${fixture.writerProjection.documentId}/sync`,
            report: () => undefined,
            status: 400,
            statusText: "Bad Request",
          };
        },
      }),
      author: fixture.author,
      documentId: fixture.writerProjection.documentId,
      execSql,
      localVersionVector: null,
      onTerminalSubmitFailure: () => {
        terminalFailures += 1;
      },
      onWriterProjectionEvicted: () => {
        evictedStore += 1;
      },
      pendingUpdates: [createPendingUpdateRecord()],
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
      resolveWriterPublicKey: writerKeyResolver({
        author: fixture.author,
        signingPublicKey: fixture.signingPublicKey,
      }),
      targetSecretKey: fixture.secretKey,
      writerProjection: epoch3Projection,
    });

    expect(synced).toBeNull();
    expect(submittedRequests.map((r) => r.contentKeyEpoch)).toEqual([3, 2]);
    expect(projectionFetches).toBe(1);
    expect(evictedStore).toBe(1);
    expect(terminalFailures).toBe(1);
  } finally {
    close();
  }
});
