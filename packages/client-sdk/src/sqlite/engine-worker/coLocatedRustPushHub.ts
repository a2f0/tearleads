import {
  dirtyEngineSlicesForMethod,
  type EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import type { CoLocatedRustEngineResultPayload } from "./coLocatedRustEngineProtocol";
import type {
  CoLocatedRustEngineCommand,
  CoLocatedRustWorkerPushHandlers,
} from "./coLocatedRustWorkerClient";

export function dirtySlicesForRustCommand(
  command: CoLocatedRustEngineCommand,
  payload?: CoLocatedRustEngineResultPayload,
): ReadonlyArray<string> {
  if (command.method === "saveDocument") {
    const saved = payload?.kind === "documentSaved" ? payload.result : null;
    return dirtyEngineSlicesForMethod(command.method, {
      calendarChanged: saved?.calendarChanged,
      calendarItemCount: saved?.calendarItemCount,
      contactChanged: saved?.contactChanged,
      contactProjected: saved?.contactProjected,
      documentKind: command.params.documentKind,
    });
  }
  if (command.method === "discardRecoveryFolder") {
    const discarded =
      payload?.kind === "recoveryFolderDiscarded"
        ? payload.result.discarded
        : undefined;
    return dirtyEngineSlicesForMethod(command.method, { discarded });
  }
  if (command.method === "abandonPolicyJournal") {
    const abandoned =
      payload?.kind === "policyJournalAbandoned"
        ? payload.abandoned
        : undefined;
    return dirtyEngineSlicesForMethod(command.method, { abandoned });
  }
  if (command.method === "discardUnreadablePolicyJournal") {
    const discarded =
      payload?.kind === "policyJournalDiscarded"
        ? payload.discarded
        : undefined;
    return dirtyEngineSlicesForMethod(command.method, { discarded });
  }
  return dirtyEngineSlicesForMethod(command.method);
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
