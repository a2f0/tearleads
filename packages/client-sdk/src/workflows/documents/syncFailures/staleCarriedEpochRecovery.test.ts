import { expect, test } from "bun:test";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import type {
  DocumentSyncApi,
  DocumentSyncPlan,
} from "../../../data/documents/shared/sync/documentSyncTypes";
import type { DocumentSyncSubmitFailure } from "../../../data/documents/shared/sync/syncSubmitFailure";
import { tryRecoverStaleCarriedEpochRejection } from "./staleCarriedEpochRecovery";

function makeProjection(input: {
  readonly contentKeyBundleStale?: boolean | undefined;
  readonly contentKeyEpoch: number;
}): DocumentWriterProjectionResponse {
  return {
    contentKeyBundle: { contentKeyEpoch: input.contentKeyEpoch },
    ...(input.contentKeyBundleStale ? { contentKeyBundleStale: true } : {}),
  } as unknown as DocumentWriterProjectionResponse;
}

function makePlan(input: {
  readonly contentKeyEpoch: number;
  readonly includeSignedBundle?: boolean | undefined;
  readonly omitBundle?: boolean | undefined;
}): DocumentSyncPlan {
  return {
    contentKeyEpoch: input.contentKeyEpoch,
    request: {
      ...(input.omitBundle
        ? {}
        : {
            contentKeyBundle: {
              contentKeyEpoch: input.contentKeyEpoch,
              ...(input.includeSignedBundle
                ? { signedBundle: { version: 1 } }
                : {}),
            },
          }),
    },
  } as unknown as DocumentSyncPlan;
}

function makeFailure(status: number | null): DocumentSyncSubmitFailure {
  return {
    code: undefined,
    message:
      "Opening a document content-key epoch requires a signed content-key bundle",
    ok: false,
    report: () => undefined,
    status,
  };
}

test("evicts cached projection and retries once when a stale cached epoch > 1 write hits 400 after server epoch rewind", async () => {
  for (const [planEpoch, includeSignedBundle, serverEpoch, stale] of [
    [2, false, 1, true],
    [3, false, 1, true],
    [2, false, 1, false],
    [2, false, 2, true],
    [3, true, 1, true],
  ] as const) {
    let evictedApi = 0;
    let evictedStore = 0;
    let fetches = 0;
    const fresh = makeProjection({
      contentKeyBundleStale: stale,
      contentKeyEpoch: serverEpoch,
    });
    const apiClient = {
      evictDocumentWriterProjection: () => {
        evictedApi += 1;
      },
      getDocumentWriterProjectionResult: async () => {
        fetches += 1;
        return { data: fresh, ok: true as const };
      },
    } as unknown as DocumentSyncApi;

    const result = await tryRecoverStaleCarriedEpochRejection({
      apiClient,
      attempt: 1,
      canRetryStaleCarriedEpoch: true,
      documentId: "doc-1",
      failure: makeFailure(400),
      maxAttempts: 3,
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
  }
});

test("negative controls: does not retry genuine 400s when server epoch matches, on epoch 1, on epoch-2 opening heals, or when retry budget is spent", async () => {
  // 1. Fresh server projection is STILL at the expected epoch (non-stale for
  // carried epoch 2, or even stale at epoch 2 for opening epoch 3) -> genuine
  // 400, no retry.
  let fetches = 0;
  const sameEpochApi = {
    evictDocumentWriterProjection: () => undefined,
    getDocumentWriterProjectionResult: async () => {
      fetches += 1;
      return {
        data: makeProjection({
          contentKeyBundleStale: fetches === 2,
          contentKeyEpoch: 2,
        }),
        ok: true as const,
      };
    },
  } as unknown as DocumentSyncApi;
  expect(
    await tryRecoverStaleCarriedEpochRejection({
      apiClient: sameEpochApi,
      attempt: 1,
      canRetryStaleCarriedEpoch: true,
      documentId: "doc-1",
      failure: makeFailure(400),
      maxAttempts: 3,
      plan: makePlan({ contentKeyEpoch: 2 }),
    }),
  ).toBeNull();
  expect(
    await tryRecoverStaleCarriedEpochRejection({
      apiClient: sameEpochApi,
      attempt: 1,
      canRetryStaleCarriedEpoch: true,
      documentId: "doc-1",
      failure: makeFailure(400),
      maxAttempts: 3,
      plan: makePlan({ contentKeyEpoch: 3, includeSignedBundle: true }),
    }),
  ).toBeNull();
  expect(fetches).toBe(2);

  // 2. Epoch 1, already-opening signedBundle, read-only (no bundle), non-400,
  // or already-retried passes must not even fetch the projection.
  let unexpectedFetches = 0;
  const noFetchApi = {
    evictDocumentWriterProjection: () => {
      unexpectedFetches += 1;
    },
    getDocumentWriterProjectionResult: async () => {
      unexpectedFetches += 1;
      return {
        data: makeProjection({ contentKeyEpoch: 1 }),
        ok: true as const,
      };
    },
  } as unknown as DocumentSyncApi;

  for (const args of [
    {
      canRetryStaleCarriedEpoch: true,
      failure: makeFailure(400),
      plan: makePlan({ contentKeyEpoch: 1 }),
    },
    {
      canRetryStaleCarriedEpoch: true,
      failure: makeFailure(400),
      plan: makePlan({ contentKeyEpoch: 2, includeSignedBundle: true }),
    },
    {
      canRetryStaleCarriedEpoch: true,
      failure: makeFailure(400),
      plan: makePlan({ contentKeyEpoch: 2, omitBundle: true }),
    },
    {
      canRetryStaleCarriedEpoch: true,
      failure: makeFailure(403),
      plan: makePlan({ contentKeyEpoch: 2 }),
    },
    {
      canRetryStaleCarriedEpoch: false,
      failure: makeFailure(400),
      plan: makePlan({ contentKeyEpoch: 2 }),
    },
  ]) {
    expect(
      await tryRecoverStaleCarriedEpochRejection({
        apiClient: noFetchApi,
        attempt: 1,
        documentId: "doc-1",
        maxAttempts: 3,
        ...args,
      }),
    ).toBeNull();
  }
  expect(unexpectedFetches).toBe(0);
});

test("returns cancelled if stillCurrent expires while fetching fresh projection", async () => {
  let current = true;
  const apiClient = {
    evictDocumentWriterProjection: () => undefined,
    getDocumentWriterProjectionResult: async () => {
      current = false;
      return {
        data: makeProjection({
          contentKeyBundleStale: true,
          contentKeyEpoch: 1,
        }),
        ok: true as const,
      };
    },
  } as unknown as DocumentSyncApi;

  expect(
    await tryRecoverStaleCarriedEpochRejection({
      apiClient,
      attempt: 1,
      canRetryStaleCarriedEpoch: true,
      documentId: "doc-1",
      failure: makeFailure(400),
      maxAttempts: 3,
      plan: makePlan({ contentKeyEpoch: 2 }),
      stillCurrent: () => current,
    }),
  ).toBe("cancelled");
});
