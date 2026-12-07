import { encodeVersionVector } from "@tearleads/loro";
import {
  addDocumentRow,
  createDocumentRowId,
  removeDocumentRow,
  setDocumentRowFields,
} from "../../../../data/documents/documentRowList";
import { createPendingUpdateFields } from "../../../../data/documents/documentSync";
import type { DocumentMutationGuard, DocumentStore } from "../../types";
import { ensureDocumentStoreReady } from "../initialization";
import { chainQueuedWrite } from "../localWriteQueue";
import {
  finishCommittedLocalWrite,
  revalidateMutationIdentityOrRetry,
  runLocalWritePersistStep,
} from "../localWriteQueue/localWriteSettlement";
import { pendingDeltaSinceBase, persistDocument } from "../persistence";
import {
  reportDocumentStoreWriteFailure,
  reportOrRetryBusyDocumentWrite,
} from "../reportWriteFailure";
import {
  canWriteDocument,
  type DocumentState,
  type DocumentStoreState,
} from "../state";
import { captureDocumentStoreSyncGeneration } from "../sync/syncGeneration";
import { resolveRowAttribution } from "./rowAttribution";

// Fixed literal: a reported message must never carry row ids or field values.
const ROW_FAILURE_MESSAGE = "Documents: row mutation failed";

async function persistRowMutation(
  state: DocumentStoreState,
  expectedLocalWriteGeneration: number,
  mutate: (doc: DocumentState) => boolean,
  options: DocumentMutationGuard,
): Promise<void> {
  if (state.localWriteGeneration !== expectedLocalWriteGeneration) {
    return;
  }
  const currentDoc = state.doc;
  if (!currentDoc || !canWriteDocument(state)) {
    return;
  }
  const generation = captureDocumentStoreSyncGeneration(state, currentDoc);
  if (!generation || options.stillCurrent?.() === false) {
    return;
  }

  const mutated = mutate(currentDoc);
  const update = mutated ? pendingDeltaSinceBase(state, currentDoc) : null;
  const pendingUpdate =
    update && update.byteLength > 0 ? createPendingUpdateFields(update) : null;
  if (!pendingUpdate) {
    const outcome = await revalidateMutationIdentityOrRetry({
      generation,
      state,
      writeDoc: currentDoc,
    });
    if (outcome.kind === "retry") {
      return persistRowMutation(
        state,
        expectedLocalWriteGeneration,
        mutate,
        options,
      );
    }
    return;
  }
  // Captured at delta time: the enqueued row proves coverage up to exactly
  // this version, so it is the frontier the persist below may publish.
  const coveredVersion = encodeVersionVector(currentDoc);
  // From here until a persist covers it, the doc holds edits SQLite lacks.
  state.unsavedLocalEdits = true;
  // Row writes change neither prose nor structured fields; setReadySnapshot
  // always re-derives rows from the doc, so preserve the text/structured fields
  // in case this write overlaps an in-flight keystroke elsewhere.
  const outcome = await runLocalWritePersistStep({
    generation,
    persist: () =>
      persistDocument(
        state,
        currentDoc,
        { snapshotEndVersion: coveredVersion },
        {
          pendingUpdate,
          preserveSnapshotStructuredFields: true,
          preserveSnapshotText: true,
        },
        generation,
      ),
    state,
    writeDoc: currentDoc,
  });
  if (outcome.kind === "retry") {
    return persistRowMutation(
      state,
      expectedLocalWriteGeneration,
      mutate,
      options,
    );
  }
  if (outcome.kind === "committed") {
    finishCommittedLocalWrite(state, generation, currentDoc);
  }
}

function queueRowMutation(
  state: DocumentStoreState,
  mutate: (doc: DocumentState) => boolean,
  options: DocumentMutationGuard,
): Promise<void> {
  const writeGeneration = state.localWriteGeneration;
  // Unlike text/structured-field writes, row writes intentionally do NOT bump
  // `state.pendingLocalWrites`: rows are never in the optimistic-preserve set —
  // `setReadySnapshot` always re-derives them from the doc — so there is no
  // optimistic snapshot for a concurrent sync pass to clobber. Input smoothness
  // during rapid edits is handled in the app layer (useDocumentRowEditing).
  return chainQueuedWrite(
    state,
    state.writeChain
      .catch(() => undefined)
      .then(() => persistRowMutation(state, writeGeneration, mutate, options))
      .catch((error: unknown) => {
        // The row change is already in the document; an empty mutation
        // persists its unsaved delta with this write's own guard.
        reportOrRetryBusyDocumentWrite(state, ROW_FAILURE_MESSAGE, error, {
          requeue: () => queueRowMutation(state, () => true, options),
          savesAll: !options.stillCurrent,
          writeGeneration,
        });
      }),
  );
}

export async function addRowToDocumentStore(
  state: DocumentStoreState,
  scheduleSync: () => void,
  fields: Readonly<Record<string, string>>,
  options: DocumentMutationGuard = {},
): Promise<string | null> {
  let ready: boolean;
  try {
    ready = await ensureDocumentStoreReady(state, scheduleSync);
    if (options.stillCurrent?.() === false) ready = false;
  } catch (error) {
    reportDocumentStoreWriteFailure(state, ROW_FAILURE_MESSAGE, error);
    return null;
  }

  if (!ready || !state.doc || !canWriteDocument(state)) {
    return null;
  }

  const id = createDocumentRowId();
  let applied = false;
  await queueRowMutation(
    state,
    (doc) => {
      addDocumentRow(doc, id, fields, resolveRowAttribution(state));
      applied = true;
      return true;
    },
    options,
  );
  // Once `addDocumentRow` mutated the document, return `id` even if the save
  // later failed or raced a runtime swap, so idempotent callers can reconcile
  // the row instead of creating a duplicate.
  return applied ? id : null;
}

export async function updateRowInDocumentStore(
  state: DocumentStoreState,
  scheduleSync: () => void,
  id: string,
  patch: Readonly<Record<string, string>>,
  options: DocumentMutationGuard = {},
): Promise<void> {
  let ready: boolean;
  try {
    ready = await ensureDocumentStoreReady(state, scheduleSync);
    if (options.stillCurrent?.() === false) ready = false;
  } catch (error) {
    reportDocumentStoreWriteFailure(state, ROW_FAILURE_MESSAGE, error);
    return;
  }

  if (!ready || !state.doc || !canWriteDocument(state)) {
    return;
  }

  await queueRowMutation(
    state,
    (doc) => setDocumentRowFields(doc, id, patch, resolveRowAttribution(state)),
    options,
  );
}

export async function removeRowFromDocumentStore(
  state: DocumentStoreState,
  scheduleSync: () => void,
  id: string,
  options: DocumentMutationGuard = {},
): Promise<void> {
  let ready: boolean;
  try {
    ready = await ensureDocumentStoreReady(state, scheduleSync);
    if (options.stillCurrent?.() === false) ready = false;
  } catch (error) {
    reportDocumentStoreWriteFailure(state, ROW_FAILURE_MESSAGE, error);
    return;
  }

  if (!ready || !state.doc || !canWriteDocument(state)) {
    return;
  }

  await queueRowMutation(state, (doc) => removeDocumentRow(doc, id), options);
}

/** The store's row writes, each counted and run on the live sync lane. */
export function createRowWrites(
  state: DocumentStoreState,
  scheduleSync: () => void,
  liveWrite: <Result>(write: () => Promise<Result>) => Promise<Result>,
): Pick<DocumentStore, "addRow" | "removeRow" | "updateRowFields"> {
  return {
    addRow: (fields, options) =>
      liveWrite(() =>
        addRowToDocumentStore(state, scheduleSync, fields, options),
      ),
    removeRow: (id, options) =>
      liveWrite(() =>
        removeRowFromDocumentStore(state, scheduleSync, id, options),
      ),
    updateRowFields: (id, patch, options) =>
      liveWrite(() =>
        updateRowInDocumentStore(state, scheduleSync, id, patch, options),
      ),
  };
}
