import type { DomainScope } from "../../data/shared/domainScope";
import {
  dispatchScopeRemoteEventsToDocumentStores,
  syncScopeConnectionToDocumentStores,
} from "../../stores/documents";
import type { InternalRuntime } from "../runtime/workflowRuntime";

/**
 * Fans a scope's append-only realtime events and server-events connection
 * attempt transitions out to its listing coverage and registered document
 * stores. Background-primed stores have no mounted view calling
 * `updateRuntime`, so without this bridge they would miss attachment-bind
 * hints, peer updates, container projection invalidations, and deferred
 * startup-probe settlements until the user opened them.
 */
export function startScopeDocumentSignals(input: {
  readonly domainScope: DomainScope;
  readonly runtimeService: InternalRuntime;
  readonly subscribeToRuntime: (listener: () => void) => () => void;
}): () => void {
  const { domainScope, runtimeService, subscribeToRuntime } = input;
  let observedEventCount = 0;
  let lastConnectionGeneration: number | null = null;
  let lastPendingConnectAttempt: number | undefined;

  const sync = (): void => {
    const workflowInput = runtimeService.workflowInput();
    if (workflowInput.state.domainScope !== domainScope) return;

    const onError = (message: string, error: unknown) => {
      workflowInput.util.logError(message, error);
    };
    const dbReady = workflowInput.infra.dbStatus === "ready";
    const { events } = workflowInput.state;
    if (events.length > observedEventCount) {
      const previousCount = observedEventCount;
      observedEventCount = events.length;
      dispatchScopeRemoteEventsToDocumentStores(
        domainScope,
        events,
        previousCount,
        { deliverToStores: dbReady, onError },
      );
    }

    const connectionGeneration =
      workflowInput.state.serverEventsConnectionGeneration ?? 0;
    const pendingConnectAttempt =
      workflowInput.state.serverEventsPendingConnectAttempt;
    if (lastConnectionGeneration === null) {
      lastConnectionGeneration = connectionGeneration;
      lastPendingConnectAttempt = pendingConnectAttempt;
      return;
    }
    if (
      connectionGeneration !== lastConnectionGeneration ||
      pendingConnectAttempt !== lastPendingConnectAttempt
    ) {
      lastConnectionGeneration = connectionGeneration;
      lastPendingConnectAttempt = pendingConnectAttempt;
      if (dbReady) {
        syncScopeConnectionToDocumentStores(
          domainScope,
          {
            connectionGeneration,
            pendingConnectAttempt,
          },
          { onError },
        );
      }
    }
  };

  sync();
  return subscribeToRuntime(sync);
}
