import { encodeVersionVector } from "@tearleads/loro";
import { writeStoredDocumentIcon } from "../../../../data/documents/documentIcon";
import { createPendingUpdateFields } from "../../../../data/documents/documentSync";
import type { DocumentRecord } from "../../../../workflows/documents";
import type { DocumentMutationGuard } from "../../types";
import { ensureDocumentStoreReady } from "../initialization";
import { chainQueuedWrite } from "../localWriteQueue";
import {
  finishCommittedLocalWrite,
  revalidateMutationIdentityOrRetry,
  runLocalWritePersistStep,
} from "../localWriteQueue/localWriteSettlement";
import { settleDocumentLocalWrite } from "../mutations";
import { pendingDeltaSinceBase, persistDocument } from "../persistence";
import {
  reportDocumentStoreWriteFailure,
  retryDocumentStoreWorkWhileBusy,
} from "../reportWriteFailure";
import {
  canWriteDocument,
  type DocumentStoreState,
  type SaveDocumentRecordOptions,
} from "../state";
import {
  captureDocumentStoreSyncGeneration,
  isDocumentStoreSyncGenerationContextCurrent,
  isDocumentStoreSyncGenerationCurrent,
} from "../sync/syncGeneration";

// Fixed literal: a reported message must never carry document content or ids.
const ICON_FAILURE_MESSAGE = "Documents: icon update failed";

/**
 * Apply and persist one icon update. Resolves true when the document durably
 * holds the requested icon (or cleared state), either because it was written
 * and saved or because it already matched.
 */
async function persistDocumentIcon(
  state: DocumentStoreState,
  expectedLocalWriteGeneration: number,
  icon: string | null,
  options: DocumentMutationGuard,
): Promise<boolean> {
  if (state.localWriteGeneration !== expectedLocalWriteGeneration) {
    return false;
  }
  const currentDoc = state.doc;
  if (!currentDoc || !canWriteDocument(state)) {
    return false;
  }
  const generation = captureDocumentStoreSyncGeneration(state, currentDoc);
  if (!generation || options.stillCurrent?.() === false) {
    return false;
  }

  const changed = writeStoredDocumentIcon(currentDoc, icon);
  if (changed) {
    currentDoc.commit();
  }
  const pendingUpdate =
    !changed && !state.unsavedLocalEdits
      ? null
      : (() => {
          const update = pendingDeltaSinceBase(state, currentDoc);
          return update.byteLength === 0
            ? null
            : createPendingUpdateFields(update);
        })();
  if (!pendingUpdate) {
    const outcome = await revalidateMutationIdentityOrRetry({
      generation,
      state,
      writeDoc: currentDoc,
    });
    if (outcome.kind === "retry") {
      return persistDocumentIcon(
        state,
        expectedLocalWriteGeneration,
        icon,
        options,
      );
    }
    return (
      outcome.kind === "committed" &&
      isDocumentStoreSyncGenerationContextCurrent(state, generation) &&
      options.stillCurrent?.() !== false
    );
  }
  const saveOptions: SaveDocumentRecordOptions = {
    preserveSnapshotStructuredFields: true,
    preserveSnapshotText: true,
  };
  const persistWithBusyRetry = (
    patch: Partial<DocumentRecord>,
    persistOptions: SaveDocumentRecordOptions,
  ) =>
    retryDocumentStoreWorkWhileBusy(
      state,
      () =>
        persistDocument(state, currentDoc, patch, persistOptions, generation),
      {
        busyMessage: ICON_FAILURE_MESSAGE,
        isCurrent: () =>
          state.localWriteGeneration === expectedLocalWriteGeneration &&
          isDocumentStoreSyncGenerationCurrent(state, generation),
      },
    );

  const coveredVersion = encodeVersionVector(currentDoc);
  state.unsavedLocalEdits = true;
  const outcome = await runLocalWritePersistStep({
    generation,
    persist: () =>
      persistWithBusyRetry(
        { snapshotEndVersion: coveredVersion },
        { ...saveOptions, pendingUpdate },
      ),
    state,
    writeDoc: currentDoc,
  });
  if (outcome.kind === "retry") {
    return persistDocumentIcon(
      state,
      expectedLocalWriteGeneration,
      icon,
      options,
    );
  }
  if (outcome.kind !== "committed") return false;
  return finishCommittedLocalWrite(state, generation, currentDoc);
}

/**
 * Set or clear the document's custom icon id (`<pack>:<name>`) as one
 * ordinary local write queued behind writes already in flight. Resolves false
 * when the update was refused or did not persist.
 */
export async function setDocumentStoreIcon(
  state: DocumentStoreState,
  scheduleSync: () => void,
  icon: string | null,
  options: DocumentMutationGuard = {},
): Promise<boolean> {
  let ready: boolean;
  try {
    ready = await ensureDocumentStoreReady(state, scheduleSync);
    if (options.stillCurrent?.() === false) ready = false;
  } catch (error) {
    reportDocumentStoreWriteFailure(state, ICON_FAILURE_MESSAGE, error);
    return false;
  }
  if (!ready || !state.doc || !canWriteDocument(state)) {
    return false;
  }

  const writeGeneration = state.localWriteGeneration;
  let saved = false;
  state.pendingLocalWrites += 1;
  await chainQueuedWrite(
    state,
    state.writeChain
      .catch(() => undefined)
      .then(async () => {
        saved = await persistDocumentIcon(
          state,
          writeGeneration,
          icon,
          options,
        );
      })
      .catch((error: unknown) => {
        reportDocumentStoreWriteFailure(state, ICON_FAILURE_MESSAGE, error);
      })
      .finally(() => {
        settleDocumentLocalWrite(state, writeGeneration);
      }),
  );
  return saved;
}
