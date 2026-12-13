import type {
  DocumentStore,
  DocumentStructuredFieldPatch,
} from "@tearleads/client-sdk";
import { loadProjectedContacts } from "./contactProjection";
import { sortContactEntries } from "./contactSnapshot";
import { contactEntryFromDocumentStore } from "./contactStoreLookup";
import {
  setContactsSnapshot,
  upsertContactEntry,
} from "./contactStoreSnapshotMutations";
import type { ContactsStoreState } from "./contactStoreTypes";
import { loadEngineProjectedContacts } from "./engineContactQueries";

export function hasContactsContainerRuntime(
  state: ContactsStoreState,
): boolean {
  const containerId = state.runtime.documents.state.containerId;
  return typeof containerId === "string" && containerId.length > 0;
}

export function ensureContactDocumentStore(
  state: ContactsStoreState,
  contactId: string,
  options: {
    readonly deferRemoteSync?: boolean | undefined;
    /** Fields a contact created by this open starts with, in its birth. */
    readonly initialFields?: DocumentStructuredFieldPatch | undefined;
  } = {},
): DocumentStore {
  const existing = state.contactDocumentStoresById.get(contactId);
  if (existing) {
    existing.store.updateRuntime(state.runtime.documents);
    return existing.store;
  }

  const store = state.runtime.openDocumentStore({
    containerId: state.runtime.documents.state.containerId,
    documentId: null,
    initialText: "",
    localId: contactId,
    ...(options.deferRemoteSync
      ? state.runtime.engineClient
        ? {
            deferInitialUpdate: true,
            initialDocumentKind: "contact",
          }
        : {}
      : {
          initialDocumentKind: "contact",
          initialStructuredFields: options.initialFields,
        }),
  });
  const project = () => {
    const entry = contactEntryFromDocumentStore(contactId, store);
    if (entry) {
      upsertContactEntry(state, entry);
    }
  };
  const unsubscribe = store.subscribe(project);
  state.contactDocumentStoresById.set(contactId, { store, unsubscribe });
  // Document stores are shared per domain: one another view already loaded is
  // ready now and emits nothing until its next change.
  project();
  return store;
}

export function resetContactsStore(state: ContactsStoreState): void {
  state.persistedDocumentsUnsubscribe?.();
  state.persistedDocumentsUnsubscribe = null;
  for (const trackedStore of state.contactDocumentStoresById.values()) {
    trackedStore.unsubscribe();
  }
  state.contactDocumentStoresById.clear();
  state.entriesById.clear();
  state.initializationGeneration += 1;
  state.initialized = false;
  state.initializePromise = null;
  state.pendingSnapshotFlush = false;
  state.writeChain = Promise.resolve();
  setContactsSnapshot(state, { entries: [], ready: false });
}

async function initializeContactsStore(
  state: ContactsStoreState,
  generation: number,
): Promise<void> {
  const documentsRuntime = state.runtime.documents;
  if (documentsRuntime.infra.dbStatus !== "ready") {
    return;
  }
  const containerId = documentsRuntime.state.containerId;
  if (!containerId) {
    return;
  }
  const execSql = documentsRuntime.infra.execSql;
  const engineClient = state.runtime.engineClient ?? null;

  const entries = engineClient
    ? await loadEngineProjectedContacts(engineClient, containerId)
    : await loadProjectedContacts(execSql, containerId);
  if (
    state.initializationGeneration !== generation ||
    state.runtime.documents.state.containerId !== containerId ||
    state.runtime.documents.infra.dbStatus !== "ready" ||
    (state.runtime.engineClient ?? null) !== engineClient ||
    state.runtime.documents.infra.execSql !== execSql
  ) {
    return;
  }
  state.entriesById = new Map(entries.map((entry) => [entry.id, entry]));
  setContactsSnapshot(state, {
    entries: sortContactEntries([...state.entriesById.values()]),
    ready: true,
  });
  for (const entry of entries) {
    ensureContactDocumentStore(state, entry.id);
  }
  state.initialized = true;
}

export function ensureContactsInitialized(state: ContactsStoreState): void {
  if (
    state.initialized ||
    state.initializePromise ||
    state.runtime.documents.infra.dbStatus !== "ready" ||
    !hasContactsContainerRuntime(state)
  ) {
    return;
  }

  const generation = state.initializationGeneration;
  const initializePromise = initializeContactsStore(state, generation)
    .catch((error: unknown) => {
      if (state.initializationGeneration !== generation) {
        return;
      }
      state.dependencies.logError("Contacts: failed to load contacts.", error);
    })
    .finally(() => {
      if (state.initializePromise === initializePromise) {
        state.initializePromise = null;
      }
    });
  state.initializePromise = initializePromise;
}

export async function waitForContactsInitialization(
  state: ContactsStoreState,
): Promise<void> {
  ensureContactsInitialized(state);
  if (state.initializePromise) {
    await state.initializePromise;
  }
}
