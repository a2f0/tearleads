import {
  DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE,
  type DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import type {
  DocumentSyncApi,
  DocumentSyncPlan,
} from "../../../data/documents/shared/sync/documentSyncTypes";
import type { DocumentSyncSubmitFailure } from "../../../data/documents/shared/sync/syncSubmitFailure";
import {
  type DocumentSyncTraceEmitter,
  traceProjectionFailed,
  traceSubmitFailed,
} from "../sync/syncTrace";

export type StaleCarriedEpochRecoveryResult =
  | "cancelled"
  | {
      readonly kind: "retry_with_projection";
      readonly writerProjection: DocumentWriterProjectionResponse;
    }
  | null;

/**
 * When a write-bearing sync attempt was planned against a cached writer
 * projection at `expectedServerEpoch > 1` (either carrying that epoch without
 * a `signedBundle`, or opening `expectedServerEpoch + 1` from a cached stale
 * projection) and the server answered `400` with
 * `document_sync_content_key_epoch_ahead`, a database restore may have rewound
 * the server to an older content-key epoch. Evict the cached projection and
 * fetch the server's current projection once: retry only if the server
 * actually reports a lower epoch, otherwise return `null` so the original
 * `400` fails terminally without resending the doomed sync request.
 */
export async function tryRecoverStaleCarriedEpochRejection(input: {
  readonly apiClient: Pick<
    DocumentSyncApi,
    "evictDocumentWriterProjection" | "getDocumentWriterProjectionResult"
  >;
  readonly attempt: number;
  readonly canRetryStaleCarriedEpoch?: boolean | undefined;
  readonly documentId: string;
  readonly failure: DocumentSyncSubmitFailure;
  readonly maxAttempts: number;
  readonly onSyncTrace?: DocumentSyncTraceEmitter | undefined;
  readonly onWriterProjectionEvicted?: (() => void) | undefined;
  readonly plan: Pick<DocumentSyncPlan, "contentKeyEpoch"> & {
    readonly request: Pick<DocumentSyncPlan["request"], "contentKeyBundle">;
  };
  readonly stillCurrent?: (() => boolean) | undefined;
}): Promise<StaleCarriedEpochRecoveryResult> {
  const bundle = input.plan.request.contentKeyBundle;
  const isCarried = bundle?.signedBundle === undefined;
  const expectedServerEpoch = isCarried
    ? input.plan.contentKeyEpoch
    : input.plan.contentKeyEpoch - 1;
  if (
    input.canRetryStaleCarriedEpoch !== true ||
    input.attempt >= input.maxAttempts ||
    input.failure.status !== 400 ||
    input.failure.code !== DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE ||
    bundle === undefined ||
    expectedServerEpoch <= 1
  ) {
    return null;
  }

  input.apiClient.evictDocumentWriterProjection?.(input.documentId);
  const fresh = await input.apiClient.getDocumentWriterProjectionResult(
    input.documentId,
    { reportErrors: false, stillCurrent: input.stillCurrent },
  );
  if (input.stillCurrent?.() === false) {
    return "cancelled";
  }
  if (!fresh.ok) {
    traceProjectionFailed(input.onSyncTrace, {
      code: fresh.code ?? undefined,
      documentId: input.documentId,
      status: fresh.status,
    });
    return null;
  }
  if (fresh.data.contentKeyBundle.contentKeyEpoch < expectedServerEpoch) {
    input.onWriterProjectionEvicted?.();
    traceSubmitFailed(input.onSyncTrace, {
      action: "retry",
      code: input.failure.code,
      documentId: input.documentId,
      status: input.failure.status,
    });
    return {
      kind: "retry_with_projection",
      writerProjection: fresh.data,
    };
  }
  return null;
}
