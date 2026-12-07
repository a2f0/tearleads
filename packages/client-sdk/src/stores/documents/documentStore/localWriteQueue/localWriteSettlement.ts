import { classifyDatabaseFailure } from "../../../../workflows/documents";
import { requestDocumentStoreSync } from "../../registry";
import { revalidateDocumentMutationIdentity } from "../mutationIdentityRevalidation";
import {
  advancePendingBaseVersion,
  clearCoveredUnsavedLocalEdits,
} from "../persistence";
import { isSupersededBusyRetryError } from "../reportWriteFailure";
import type {
  DocumentState,
  DocumentStoreState,
  PersistedDocumentRecord,
} from "../state";
import {
  type DocumentStoreSyncGeneration,
  isDocumentStoreSyncGenerationContextCurrent,
} from "../sync/syncGeneration";

/** Whether `persisted` actually committed this write's mutation to SQLite. */
function isCommittedDocumentPersist(
  persisted: PersistedDocumentRecord | null,
): persisted is PersistedDocumentRecord {
  return (
    persisted !== null &&
    !persisted.pullContinuationSuperseded &&
    !persisted.syncIdentitySuperseded
  );
}

/**
 * Whether an aborted persist (nothing committed to SQLite) should re-apply on
 * the store's replacement document. True only when a same-identity reload
 * replaced `writeDoc` while keeping the write generation and runtime context;
 * access revocations, caller guards, and coalesced tickets are re-checked at
 * the top of the retry loop before mutating the replacement document.
 */
function shouldRetryLocalWriteAfterReload(
  state: DocumentStoreState,
  generation: DocumentStoreSyncGeneration,
  writeDoc: DocumentState,
): boolean {
  return (
    state.doc !== null &&
    state.doc !== writeDoc &&
    isDocumentStoreSyncGenerationContextCurrent(state, generation)
  );
}

function isRetryableReloadBusyError(
  state: DocumentStoreState,
  generation: DocumentStoreSyncGeneration,
  writeDoc: DocumentState,
  error: unknown,
): boolean {
  return (
    (isSupersededBusyRetryError(error) ||
      classifyDatabaseFailure(error) === "busy") &&
    shouldRetryLocalWriteAfterReload(state, generation, writeDoc)
  );
}

export type LocalWritePersistOutcome =
  | { readonly kind: "committed"; readonly persisted: PersistedDocumentRecord }
  | { readonly kind: "retry" }
  | { readonly kind: "stop" };

/**
 * Run one local write's durable persist and classify the result:
 * - `"committed"`: the write landed in SQLite (even if a same-identity reload
 *   replaced `writeDoc` immediately afterward, so the replacement doc carries
 *   it and the write must not re-apply).
 * - `"retry"`: nothing committed because a same-identity reload replaced
 *   `writeDoc` while this write was in flight; re-check guards and re-apply.
 * - `"stop"`: refused, superseded, or torn down; leave rolled back.
 */
export async function runLocalWritePersistStep(input: {
  readonly generation: DocumentStoreSyncGeneration;
  readonly persist: () => Promise<PersistedDocumentRecord | null>;
  readonly state: DocumentStoreState;
  readonly writeDoc: DocumentState;
}): Promise<LocalWritePersistOutcome> {
  let persisted: PersistedDocumentRecord | null;
  try {
    persisted = await input.persist();
  } catch (error) {
    if (
      isRetryableReloadBusyError(
        input.state,
        input.generation,
        input.writeDoc,
        error,
      )
    ) {
      return { kind: "retry" };
    }
    throw error;
  }
  if (!persisted) {
    return shouldRetryLocalWriteAfterReload(
      input.state,
      input.generation,
      input.writeDoc,
    )
      ? { kind: "retry" }
      : { kind: "stop" };
  }
  return isCommittedDocumentPersist(persisted)
    ? { kind: "committed", persisted }
    : { kind: "stop" };
}

export function revalidateMutationIdentityOrRetry(input: {
  readonly generation: DocumentStoreSyncGeneration;
  readonly state: DocumentStoreState;
  readonly writeDoc: DocumentState;
}): Promise<LocalWritePersistOutcome> {
  return runLocalWritePersistStep({
    generation: input.generation,
    persist: () =>
      revalidateDocumentMutationIdentity({
        currentDoc: input.writeDoc,
        generation: input.generation,
        state: input.state,
      }),
    state: input.state,
    writeDoc: input.writeDoc,
  });
}

/**
 * Advance outgoing tracking and request sync after a local write committed to
 * SQLite. If a same-identity reload replaced `writeDoc` after the SQL commit,
 * the replacement doc and its `pendingBaseVersion` already carry this commit,
 * so skip touching the retired doc while still lifting any deferred birth hold
 * and requesting sync.
 */
export function finishCommittedLocalWrite(
  state: DocumentStoreState,
  generation: DocumentStoreSyncGeneration,
  writeDoc: DocumentState,
): boolean {
  if (!isDocumentStoreSyncGenerationContextCurrent(state, generation)) {
    return false;
  }
  if (state.doc === writeDoc) {
    advancePendingBaseVersion(state, writeDoc);
    requestDocumentStoreSync(state);
    return true;
  }
  clearCoveredUnsavedLocalEdits(state);
  if (state.deferInitialUpdate) {
    state.deferInitialUpdate = false;
  }
  requestDocumentStoreSync(state);
  return true;
}
