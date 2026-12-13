import {
  type DirtySliceSaveHints,
  dirtyEngineSlicesForMethod,
  type EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import type { CoLocatedRustEngineResultPayload } from "./coLocatedRustEngineProtocol";
import type {
  CoLocatedRustEngineCommand,
  CoLocatedRustWorkerPushHandlers,
} from "./coLocatedRustWorkerClient";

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
    persisted: snap?.persisted,
  };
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
    case "runIndexBackfillBatch": {
      const res =
        payload?.kind === "indexBackfillBatch" ? payload.result : null;
      return {
        processedContainers: res?.processedContainers,
        processedDocuments: res?.processedDocuments,
        prunedContainerOrphans: res?.prunedContainerOrphans,
        prunedDocumentOrphans: res?.prunedDocumentOrphans,
      };
    }
    case "discardRecoveryFolder":
      return {
        discarded:
          payload?.kind === "recoveryFolderDiscarded"
            ? payload.result.discarded
            : undefined,
      };
    case "abandonPolicyJournal":
      return {
        abandoned:
          payload?.kind === "policyJournalAbandoned"
            ? payload.abandoned
            : undefined,
      };
    case "discardUnreadablePolicyJournal":
      return {
        discarded:
          payload?.kind === "policyJournalDiscarded"
            ? payload.discarded
            : undefined,
      };
    case "bootstrapLocalRootContainer":
      return {
        created:
          payload?.kind === "localRootBootstrapped"
            ? payload.result.created
            : undefined,
      };
    case "dismissLocalSyncNotice":
      return {
        dismissed:
          payload?.kind === "localSyncNoticeDismissed"
            ? payload.result.dismissed
            : undefined,
      };
    default:
      return undefined;
  }
}

export function dirtySlicesForRustCommand(
  command: CoLocatedRustEngineCommand,
  payload?: CoLocatedRustEngineResultPayload,
): ReadonlyArray<string> {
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

export class CoLocatedRustPushEventHub {
  private readonly subscribers = new Set<CoLocatedRustWorkerPushHandlers>();

  constructor(private readonly base: CoLocatedRustWorkerPushHandlers) {}

  subscribe(handlers: CoLocatedRustWorkerPushHandlers): () => void {
    this.subscribers.add(handlers);
    return () => {
      this.subscribers.delete(handlers);
    };
  }

  emitInvalidation(sliceKeys: ReadonlyArray<string>): void {
    invokeSafely(
      this.base.onInvalidateSlices
        ? () => this.base.onInvalidateSlices?.(sliceKeys)
        : undefined,
    );
    for (const sub of this.subscribers) {
      invokeSafely(
        sub.onInvalidateSlices
          ? () => sub.onInvalidateSlices?.(sliceKeys)
          : undefined,
      );
    }
  }

  emitSyncStatus(status: EngineWasmSyncStatus): void {
    invokeSafely(
      this.base.onSyncStatus
        ? () => this.base.onSyncStatus?.(status)
        : undefined,
    );
    for (const sub of this.subscribers) {
      invokeSafely(
        sub.onSyncStatus ? () => sub.onSyncStatus?.(status) : undefined,
      );
    }
  }

  emitSyncError(message: string): void {
    invokeSafely(
      this.base.onSyncError
        ? () => this.base.onSyncError?.(message)
        : undefined,
    );
    for (const sub of this.subscribers) {
      invokeSafely(
        sub.onSyncError ? () => sub.onSyncError?.(message) : undefined,
      );
    }
  }

  clear(): void {
    this.subscribers.clear();
  }
}
