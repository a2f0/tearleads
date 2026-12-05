import type { DocumentSyncResponse } from "@tearleads/validators/response";
import { persistedDocumentSyncStateFromResponse } from "../../../data/documents/shared/responses";
import type {
  DocumentSyncPlan,
  SyncRemoteDocumentResult,
} from "../../../data/documents/shared/sync/documentSyncTypes";
import { isDocumentSyncUpdateIsolationError } from "../../../data/documents/shared/sync/documentSyncUpdateIsolation";
import type { DocumentWriterPublicKeyResolver } from "../../../data/documents/shared/types";

/** The result of a read-only page that served no update. */
function emptyPageSyncResult(input: {
  readonly persistedState: SyncRemoteDocumentResult["persistedState"];
  readonly plan: DocumentSyncPlan;
  readonly pullComplete: boolean;
  readonly response: DocumentSyncResponse;
}): SyncRemoteDocumentResult {
  return {
    contentKey: new Uint8Array(),
    decryptedUpdates: [],
    exhaustedPendingUpdateCount: 0,
    hasDeferredPendingUpdates: false,
    hasHeldPull: false,
    hasIncompletePull: !input.pullComplete,
    persistedState: input.persistedState,
    plan: input.plan,
    rekeyedPendingUpdateIds: [],
    response: input.response,
    settledPendingUpdateIds: [],
    voidedUpdates: [],
  };
}

/**
 * Settles a read-only page that served no update, or returns null when the
 * state it left cannot be verified: the caller then plans the pass afresh.
 */
export async function settleEmptyReadOnlyPage(
  input: {
    readonly historyVerification?: boolean | undefined;
    readonly resolveWriterPublicKey: DocumentWriterPublicKeyResolver;
  },
  plan: DocumentSyncPlan,
  submitted: {
    readonly pullComplete: boolean;
    readonly response: DocumentSyncResponse;
  },
): Promise<SyncRemoteDocumentResult | null> {
  try {
    const persistedState = await persistedDocumentSyncStateFromResponse(
      plan,
      submitted.response,
      { resolveWriterPublicKey: input.resolveWriterPublicKey },
    );
    return emptyPageSyncResult({
      persistedState,
      plan,
      pullComplete: submitted.pullComplete,
      response: submitted.response,
    });
  } catch (error) {
    if (
      input.historyVerification === true ||
      isDocumentSyncUpdateIsolationError(error)
    ) {
      throw error;
    }
    return null;
  }
}
