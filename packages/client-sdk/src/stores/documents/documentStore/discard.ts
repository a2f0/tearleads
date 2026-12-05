import type { DomainScope } from "../../../data/shared/domainScope";
import {
  type ClientSQLiteTransactionScope,
  type DocumentsPersistence,
  defaultDocumentsPersistence,
  deleteLocalDocumentCopyIfEligible,
  discardPersistedDocumentToShell,
  type LocalDocumentDiscardMode,
  reclaimDocumentOrphanBlobs,
} from "../../../workflows/documents";
import {
  emitPersistedDocumentDeletion,
  findRegisteredDocumentStoreByLocalId,
  unregisterDocumentStoreByLocalId,
} from "../registry";
import type { DocumentStore, DocumentsRuntime } from "../types";
import { chainIdentityWrite } from "./identityWriteChain";
import { runDocumentOrphanMaintenance } from "./orphanMaintenance";
import {
  type DocumentStoreState,
  markDocumentStoreRemoved,
  resetDocumentStore,
} from "./state";

/**
 * User-initiated escape hatch for a document whose queued local writes can no
 * longer sync (e.g. an outgoing queue whose update ids conflict forever):
 * convert the locally persisted document to the freshly-discovered-share
 * shell (documentId kept, empty snapshot, queue/history/failure rows
 * dropped) so the store re-hydrates the server copy. The shell matters twice
 * over: priming's candidate scan reads the documents rows themselves, so a
 * fully deleted record would never be restored after a restart, and
 * re-initialization needs the record to hydrate instead of eagerly creating
 * a blank document. discardPersistedDocumentToShell owns the row-level
 * sequence — including refusing local-only, unlinked, and move-pending
 * documents under its serialized mutation — and converts the record in
 * place, so no step leaves the document row absent.
 *
 * The caller restarts initialization after this settles (success or not);
 * the reset store then hydrates from whatever rows the sequence left. That
 * restart must happen OUTSIDE the identity-chained task — initialization
 * chains identity writes of its own, so starting it there would deadlock.
 */
export async function discardDocumentStoreLocalState(
  state: DocumentStoreState,
  expectedDocumentId: string,
): Promise<boolean> {
  const runtime = state.runtime;
  if (runtime.infra.dbStatus !== "ready") {
    return false;
  }

  // Cheap eligibility probe before disturbing the live store: an obviously
  // ineligible document (local-only, unlinked, or one whose identity is not
  // the one the caller asked to discard) returns without stopping writes.
  // The workflow re-checks under its serialized mutation, so a status change
  // between here and there is still refused safely.
  const execSql = runtime.infra.execSql;
  const record = await state.persistence.loadDocument(execSql, state.localId);
  if (
    !record?.documentId ||
    record.documentId !== expectedDocumentId ||
    !record.containerId
  ) {
    return false;
  }

  // Stop local writes before draining: dropping the live doc rejects new
  // mutations at queue time, and the generation bump invalidates queued
  // write tasks that have not started (and in-flight attachment passes and
  // initializations, which re-check the generation inside their writes'
  // serialized mutations).
  state.doc = null;
  state.localWriteGeneration += 1;
  // Drain OUTSIDE the identity chain. Write-chain tasks can themselves enter
  // the identity chain (the stale-heal recovery installs its rebuilt
  // document that way), so awaiting the write chain while holding an
  // identity-chain slot would deadlock: the drained task would queue behind
  // this one and each would wait on the other forever. Out here the drain is
  // a plain await; whatever the drained tasks chain onto the identity chain
  // runs before the teardown task below and is superseded by it.
  await state.writeChain.catch(() => undefined);

  return chainIdentityWrite(state, async () => {
    let shell: Awaited<ReturnType<typeof discardPersistedDocumentToShell>>;
    try {
      shell = await discardPersistedDocumentToShell({
        documentProjectors: runtime.infra.documentProjectors,
        execSql,
        expectedDocumentId,
        localId: state.localId,
        persistence: state.persistence,
      });
    } catch {
      // The conversion is in-place, so an interrupted sequence still leaves a
      // loadable record (old or shell). Reset so re-initialization reloads
      // whatever survived instead of running on the dropped live doc.
      resetDocumentStore(state);
      runtime.util.log(
        `Documents: discard failed for document ${state.localId}; store reset to reload persisted state`,
      );
      return false;
    }
    if (!shell.discarded) {
      // Refused under the lock (a move intent, or an identity change since
      // the probe): rows are untouched; reset so the store reloads them.
      resetDocumentStore(state);
      return false;
    }

    // The conversion queued the bytes its dropped rows pointed to; the
    // reclaim deletes each only once no other row references it.
    void runDocumentOrphanMaintenance(state);
    resetDocumentStore(state);
    runtime.util.log(
      `Documents: discarded local edits for document ${state.localId}; re-pulling the server copy`,
    );
    return true;
  });
}

export async function flushDocumentStoreWrites(
  state: DocumentStoreState,
): Promise<void> {
  await state.writeChain.catch(() => undefined);
}

/**
 * Store-serialized local teardown for an orphaned remote-backed document or a
 * local-only document. Stops new writes, drains `writeChain` outside the
 * identity chain, verifies eligibility inside SQLite's immediate transaction,
 * and emits `emitPersistedDocumentDeletion` on success.
 */
export async function teardownDocumentStoreLocalCopy(
  state: DocumentStoreState,
  mode: LocalDocumentDiscardMode,
  options: {
    readonly hasActiveDocumentLinks?:
      | ((
          tx: ClientSQLiteTransactionScope,
          documentId: string,
        ) => Promise<boolean>)
      | undefined;
  } = {},
): Promise<boolean> {
  const runtime = state.runtime;
  if (runtime.infra.dbStatus !== "ready") {
    return false;
  }

  // Cheap eligibility probe before disturbing the live store so an obviously
  // ineligible call never drops in-flight edits or forces a reload. The
  // persistence layer re-checks under its serialized transaction.
  const record = await state.persistence.loadDocument(
    runtime.infra.execSql,
    state.localId,
  );
  const eligible =
    record !== null &&
    (mode === "local-only"
      ? record.documentId === null
      : record.documentId !== null && record.containerId === null);
  if (!eligible) {
    return false;
  }

  state.doc = null;
  state.localWriteGeneration += 1;
  await state.writeChain.catch(() => undefined);

  return chainIdentityWrite(state, async () => {
    let deleted = false;
    try {
      deleted = await deleteLocalDocumentCopyIfEligible({
        deleteDocumentPlacements: runtime.deleteDocumentPlacements,
        documentProjectors: runtime.infra.documentProjectors,
        execSql: runtime.infra.execSql,
        hasActiveDocumentLinks: options.hasActiveDocumentLinks,
        localId: state.localId,
        mode,
        onDeletedInMutation: () => {
          markDocumentStoreRemoved(state);
        },
        persistence: state.persistence,
      });
    } catch {
      resetDocumentStore(state);
      return false;
    }
    if (!deleted) {
      resetDocumentStore(state);
      return false;
    }
    void runDocumentOrphanMaintenance(state);
    emitPersistedDocumentDeletion(runtime.state.domainScope, state.localId);
    runtime.util.log(
      `Documents: discarded ${mode} local copy ${state.localId}`,
    );
    return true;
  });
}

interface DocumentStoreLocalCopyHooks {
  readonly discardLocalCopy: (
    mode: LocalDocumentDiscardMode,
    options?: {
      readonly hasActiveDocumentLinks?:
        | ((
            tx: ClientSQLiteTransactionScope,
            documentId: string,
          ) => Promise<boolean>)
        | undefined;
    },
  ) => Promise<boolean>;
  readonly flushWrites: () => Promise<void>;
}

const localCopyHooksByStore = new WeakMap<
  DocumentStore,
  DocumentStoreLocalCopyHooks
>();

export function registerDocumentStoreLocalCopyHooks(
  store: DocumentStore,
  hooks: DocumentStoreLocalCopyHooks,
): void {
  localCopyHooksByStore.set(store, hooks);
}

export function forwardDocumentStoreLocalCopyHooks(
  facade: DocumentStore,
  backingStore: DocumentStore,
): void {
  const hooks = localCopyHooksByStore.get(backingStore);
  if (hooks) {
    localCopyHooksByStore.set(facade, hooks);
  }
}

export async function flushRegisteredDocumentStoreWrites(
  domainScope: DomainScope,
  localId: string,
): Promise<void> {
  const store = findRegisteredDocumentStoreByLocalId(domainScope, localId);
  if (!store) return;
  await localCopyHooksByStore.get(store)?.flushWrites();
}

export interface DiscardLocalDocumentCopyInput {
  readonly domainScope: DomainScope;
  readonly hasActiveDocumentLinks?:
    | ((
        tx: ClientSQLiteTransactionScope,
        documentId: string,
      ) => Promise<boolean>)
    | undefined;
  readonly localId: string;
  readonly persistence?: DocumentsPersistence | undefined;
  readonly runtime: Pick<
    DocumentsRuntime,
    "deleteDocumentPlacements" | "infra" | "util"
  >;
}

async function discardLocalDocumentCopy(
  mode: LocalDocumentDiscardMode,
  input: DiscardLocalDocumentCopyInput,
): Promise<boolean> {
  const registered = findRegisteredDocumentStoreByLocalId(
    input.domainScope,
    input.localId,
  );
  if (registered) {
    const hooks = localCopyHooksByStore.get(registered);
    if (hooks) {
      const discarded = await hooks.discardLocalCopy(mode, {
        hasActiveDocumentLinks: input.hasActiveDocumentLinks,
      });
      if (discarded) {
        unregisterDocumentStoreByLocalId(input.domainScope, input.localId);
      }
      return discarded;
    }
  }

  if (input.runtime.infra.dbStatus !== "ready") {
    return false;
  }
  const persistence = input.persistence ?? defaultDocumentsPersistence;
  const deleted = await deleteLocalDocumentCopyIfEligible({
    deleteDocumentPlacements: input.runtime.deleteDocumentPlacements,
    documentProjectors: input.runtime.infra.documentProjectors,
    execSql: input.runtime.infra.execSql,
    hasActiveDocumentLinks: input.hasActiveDocumentLinks,
    localId: input.localId,
    mode,
    persistence,
  });
  if (!deleted) {
    return false;
  }
  void reclaimDocumentOrphanBlobs(input.runtime, persistence);
  emitPersistedDocumentDeletion(input.domainScope, input.localId);
  input.runtime.util.log(
    `Documents: discarded ${mode} local copy ${input.localId}`,
  );
  return true;
}

/**
 * Store-safe local teardown for an unlinked remote-backed document
 * (`containerId === null && documentId !== null`), including preserved
 * `remotely_purged` copies. Never calls remote APIs or writes purge checkpoints.
 */
export function discardOrphanedDocument(
  input: DiscardLocalDocumentCopyInput,
): Promise<boolean> {
  return discardLocalDocumentCopy("orphaned", input);
}

/**
 * Store-safe local teardown for a local-only document (`documentId === null`).
 * Serializes through any open `DocumentStore` so racing edits cannot resurrect
 * the discarded document.
 */
export function discardLocalOnlyDocument(
  input: DiscardLocalDocumentCopyInput,
): Promise<boolean> {
  return discardLocalDocumentCopy("local-only", input);
}
