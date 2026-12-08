import {
  isContainerProjectionInvalidationHint,
  isDocumentUpdateCreatedEvent,
} from "../../data/documents/documentSync";
import type { DomainScope } from "../../data/shared/domainScope";
import { getOrCreateDocumentListingCoverage } from "./listingCoverage";
import {
  findRegisteredDocumentStoreByDocumentId,
  listRegisteredDocumentStores,
} from "./registry";
import type { DocumentStore } from "./types";

export interface ScopeDocumentConnectionState {
  readonly connectionGeneration: number;
  readonly pendingConnectAttempt: number | undefined;
}

export interface DocumentStoreScopeSignalHooks {
  readonly awaitsAttachmentCopy: () => boolean;
  readonly deliverRemoteEvents: (events: ReadonlyArray<unknown>) => void;
  readonly syncConnection: (connection: ScopeDocumentConnectionState) => void;
}

const scopeSignalHooks = new WeakMap<
  DocumentStore,
  DocumentStoreScopeSignalHooks
>();

/** Registers how a backing store receives scope-level hints and connection state. */
export function registerDocumentStoreScopeSignals(
  store: DocumentStore,
  hooks: DocumentStoreScopeSignalHooks,
): void {
  scopeSignalHooks.set(store, hooks);
}

/** Forwards scope-level signal hooks from a facade to the backing store it wraps. */
export function forwardDocumentStoreScopeSignals(
  facade: DocumentStore,
  target: DocumentStore,
): void {
  scopeSignalHooks.set(facade, {
    awaitsAttachmentCopy: () =>
      scopeSignalHooks.get(target)?.awaitsAttachmentCopy() ?? false,
    deliverRemoteEvents: (events) => {
      scopeSignalHooks.get(target)?.deliverRemoteEvents(events);
    },
    syncConnection: (connection) => {
      scopeSignalHooks.get(target)?.syncConnection(connection);
    },
  });
}

type ScopeSignalErrorHandler = (message: string, error: unknown) => void;

function invokeStoreScopeSignal(
  run: () => void,
  message: string,
  onError?: ScopeSignalErrorHandler | undefined,
): void {
  try {
    run();
  } catch (error) {
    onError?.(message, error);
  }
}

/**
 * Records new update hints in the scope's listing coverage and delivers newly
 * arrived events to affected registered document stores, including stores that
 * were primed in the background with no mounted view driving `updateRuntime`.
 */
export function dispatchScopeRemoteEventsToDocumentStores(
  domainScope: DomainScope,
  events: ReadonlyArray<unknown>,
  sinceIndex: number,
  options?: {
    readonly deliverToStores?: boolean | undefined;
    readonly onError?: ScopeSignalErrorHandler | undefined;
  },
): void {
  getOrCreateDocumentListingCoverage(domainScope).observeEvents(events);
  if (options?.deliverToStores === false) return;

  const newEvents = events.slice(sinceIndex);
  if (newEvents.length === 0) return;

  const onError = options?.onError;
  if (newEvents.some(isContainerProjectionInvalidationHint)) {
    for (const store of listRegisteredDocumentStores(domainScope)) {
      invokeStoreScopeSignal(
        () => scopeSignalHooks.get(store)?.deliverRemoteEvents(events),
        "Documents: failed to deliver scope remote events to store",
        onError,
      );
    }
    return;
  }

  const documentIds = new Set<string>();
  for (const event of newEvents) {
    if (isDocumentUpdateCreatedEvent(event)) {
      documentIds.add(event.documentId);
    }
  }
  for (const documentId of documentIds) {
    const store = findRegisteredDocumentStoreByDocumentId(
      domainScope,
      documentId,
    );
    if (store) {
      invokeStoreScopeSignal(
        () => scopeSignalHooks.get(store)?.deliverRemoteEvents(events),
        "Documents: failed to deliver scope remote events to store",
        onError,
      );
    }
  }
}

/**
 * Delivers connection-attempt transitions to registered stores that are still
 * loading or holding a deferred startup probe.
 */
export function syncScopeConnectionToDocumentStores(
  domainScope: DomainScope,
  connection: ScopeDocumentConnectionState,
  options?: { readonly onError?: ScopeSignalErrorHandler | undefined },
): void {
  for (const store of listRegisteredDocumentStores(domainScope)) {
    invokeStoreScopeSignal(
      () => scopeSignalHooks.get(store)?.syncConnection(connection),
      "Documents: failed to sync scope connection state to store",
      options?.onError,
    );
  }
}

/**
 * Asks every registered background/startup store whose loaded document still
 * lacks attachment bytes for one remote pull, returning how many were asked.
 * Attachment binds do not change a document's update count or access head, so
 * a reconnect listing owes no read for bytes still missing after a gap.
 */
export function requestRemoteSyncsOfStoresAwaitingAttachments(
  domainScope: DomainScope,
  options?: { readonly onError?: ScopeSignalErrorHandler | undefined },
): number {
  let requested = 0;
  for (const store of listRegisteredDocumentStores(domainScope)) {
    invokeStoreScopeSignal(
      () => {
        if (!scopeSignalHooks.get(store)?.awaitsAttachmentCopy()) return;
        store.requestRemoteSync();
        requested += 1;
      },
      "Documents: failed to request attachment catch-up sync for store",
      options?.onError,
    );
  }
  return requested;
}
