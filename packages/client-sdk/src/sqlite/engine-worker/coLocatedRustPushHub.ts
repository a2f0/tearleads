import {
  type DirtySliceSaveHints,
  dirtyEngineSlicesForMethod,
  type EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import type {
  CoLocatedRustEngineCommand,
  CoLocatedRustWorkerPushHandlers,
} from "./protocol/coLocatedRustCommandTypes";
import type { CoLocatedRustEngineResultPayload } from "./protocol/coLocatedRustEngineProtocol";
import type { EngineHttpMetricEvent } from "./sync/coLocatedRustSyncHttp";

function extractSessionDirtyHints(
  command: Extract<
    CoLocatedRustEngineCommand,
    { readonly method: "openDocumentSession" | "applyDocumentSessionEdit" }
  >,
  payload?: CoLocatedRustEngineResultPayload,
): DirtySliceSaveHints {
  const snap =
    payload?.kind === "documentSessionSnapshot" ? payload.snapshot : null;
  if (command.method === "openDocumentSession") {
    return {
      calendarChanged: snap?.calendarChanged,
      contactChanged: snap?.contactChanged,
      created: snap?.created,
      documentKind: snap?.documentKind ?? command.params.documentKind,
    };
  }
  return {
    calendarChanged: snap?.calendarChanged,
    contactChanged: snap?.contactChanged,
    documentKind: snap?.documentKind,
    overtaken: snap?.overtaken,
    persisted: snap?.persisted,
  };
}

function extractPayloadDirtyHints(
  payload?: CoLocatedRustEngineResultPayload,
): DirtySliceSaveHints | undefined {
  switch (payload?.kind) {
    case "indexBackfillBatch":
      return {
        processedContainers: payload.result.processedContainers,
        processedDocuments: payload.result.processedDocuments,
        prunedContainerOrphans: payload.result.prunedContainerOrphans,
        prunedDocumentOrphans: payload.result.prunedDocumentOrphans,
      };
    case "recoveryFolderDiscarded":
    case "blockedContainerCreateDiscarded":
      return { discarded: payload.result.discarded };
    case "policyJournalAbandoned":
      return { abandoned: payload.abandoned };
    case "policyJournalDiscarded":
      return { discarded: payload.discarded };
    case "localRootBootstrapped":
      return { created: payload.result.created };
    case "systemContainerEnsured":
      return {
        created: payload.result.created,
        documentsMoved: payload.result.documentsMoved,
        intentEnqueued: payload.result.intentEnqueued,
        metadataUpdated: payload.result.metadataUpdated,
        promoted: payload.result.promoted,
      };
    case "localSyncNoticeDismissed":
      return { dismissed: payload.result.dismissed };
    case "heldPlaceConfirmed":
      return { confirmed: payload.result.confirmed };
    case "downloadHistoryCleared":
      return { cleared: payload.cleared };
    case "blobThumbnailsCleared":
      return { cleared: payload.clearedCount > 0 };
    case "documentCopied":
      return payload.result.saved;
    case "documentContentRestored":
      return {
        calendarChanged: payload.result.calendarChanged,
        changed: payload.result.changed,
        contactChanged: payload.result.contactChanged,
      };
    default:
      return undefined;
  }
}

function extractDirtySliceHints(
  command: CoLocatedRustEngineCommand,
  payload?: CoLocatedRustEngineResultPayload,
): DirtySliceSaveHints | undefined {
  switch (command.method) {
    case "saveDocument": {
      const saved = payload?.kind === "documentSaved" ? payload.result : null;
      return {
        calendarChanged: saved?.calendarChanged,
        calendarItemCount: saved?.calendarItemCount,
        contactChanged: saved?.contactChanged,
        contactProjected: saved?.contactProjected,
        documentKind: command.params.documentKind,
      };
    }
    case "openDocumentSession":
    case "applyDocumentSessionEdit":
      return extractSessionDirtyHints(command, payload);
    default:
      return extractPayloadDirtyHints(payload);
  }
}

export function dirtySlicesForRustCommand(
  command: CoLocatedRustEngineCommand,
  payload?: CoLocatedRustEngineResultPayload,
): ReadonlyArray<string> {
  if (command.method === "remoteBillingWorkflow") {
    return dirtyEngineSlicesForMethod("remoteOrgWorkflow");
  }
  if (command.method === "remoteRootBillingAdmin") {
    return dirtyEngineSlicesForMethod("remoteRootAdmin");
  }
  return dirtyEngineSlicesForMethod(
    command.method,
    extractDirtySliceHints(command, payload),
  );
}

function invokeSafely(fn: (() => void) | undefined): void {
  if (!fn) return;
  try {
    fn();
  } catch {
    // Listener errors must never disrupt coordinator dispatch or cross-tab relay.
  }
}

export function pickCoLocatedPushHandlers(
  options: CoLocatedRustWorkerPushHandlers,
): CoLocatedRustWorkerPushHandlers {
  return {
    ...(options.onEngineRestart
      ? { onEngineRestart: options.onEngineRestart }
      : {}),
    ...(options.onHttpMetric ? { onHttpMetric: options.onHttpMetric } : {}),
    ...(options.onInvalidateSlices
      ? { onInvalidateSlices: options.onInvalidateSlices }
      : {}),
    ...(options.onPaymentRequired
      ? { onPaymentRequired: options.onPaymentRequired }
      : {}),
    ...(options.onSyncError ? { onSyncError: options.onSyncError } : {}),
    ...(options.onSyncStatus ? { onSyncStatus: options.onSyncStatus } : {}),
    ...(options.onSyncTrace ? { onSyncTrace: options.onSyncTrace } : {}),
  };
}

export function createCoordinatorWorkerPushHandlers(
  pushHub: CoLocatedRustPushEventHub,
  onInvalidateSlices: (sliceKeys: ReadonlyArray<string>) => void,
  onPaymentRequired: (organizationId: string) => void,
  onSyncStatus: (status: EngineWasmSyncStatus) => void,
): CoLocatedRustWorkerPushHandlers {
  return {
    onHttpMetric: (event) => pushHub.emitHttpMetric(event),
    onInvalidateSlices,
    onPaymentRequired,
    onSyncError: (message) => pushHub.emitSyncError(message),
    onSyncStatus,
    onSyncTrace: (message) => pushHub.emitSyncTrace(message),
  };
}

export class CoLocatedRustPushEventHub {
  private readonly subscribers = new Set<CoLocatedRustWorkerPushHandlers>();

  constructor(private readonly base: CoLocatedRustWorkerPushHandlers) {}

  subscribe(handlers: CoLocatedRustWorkerPushHandlers): () => void {
    this.subscribers.add(handlers);
    return () => {
      this.subscribers.delete(handlers);
    };
  }

  private dispatch(
    invoke: (handlers: CoLocatedRustWorkerPushHandlers) => void,
  ): void {
    invokeSafely(() => invoke(this.base));
    for (const sub of this.subscribers) {
      invokeSafely(() => invoke(sub));
    }
  }

  emitEngineRestart(): void {
    this.dispatch((handlers) => handlers.onEngineRestart?.());
  }

  emitHttpMetric(event: EngineHttpMetricEvent): void {
    this.dispatch((handlers) => handlers.onHttpMetric?.(event));
  }

  emitInvalidation(sliceKeys: ReadonlyArray<string>): void {
    this.dispatch((handlers) => handlers.onInvalidateSlices?.(sliceKeys));
  }

  emitPaymentRequired(organizationId: string): void {
    this.dispatch((handlers) => handlers.onPaymentRequired?.(organizationId));
  }

  emitSyncStatus(status: EngineWasmSyncStatus): void {
    this.dispatch((handlers) => handlers.onSyncStatus?.(status));
  }

  emitSyncError(message: string): void {
    this.dispatch((handlers) => handlers.onSyncError?.(message));
  }

  emitSyncTrace(message: string): void {
    this.dispatch((handlers) => handlers.onSyncTrace?.(message));
  }

  clear(): void {
    this.subscribers.clear();
  }
}
