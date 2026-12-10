import {
  dirtyEngineSlicesForMethod,
  type EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import type { CoLocatedRustBroadcastChannel } from "./coLocatedRustCrossTab";
import type { CoLocatedRustEngineResultPayload } from "./coLocatedRustEngineProtocol";
import type {
  CoLocatedRustDedicatedWorker,
  CoLocatedRustEngineCommand,
  CoLocatedRustWorkerPushHandlers,
} from "./coLocatedRustWorkerClient";
import type { EngineWorkerLeaderState } from "./engineWorkerLeaderMachine";
import type {
  CoLocatedEngineOpenOptions,
  CoLocatedLockManager,
} from "./protocol";

export const DEFAULT_RUST_COMMAND_TIMEOUT_MS = 15_000;
export const DEFAULT_RUST_RETRY_BASE_DELAY_MS = 250;
const MAX_RUST_RETRY_DELAY_MS = 4_000;

export function computeRustRetryDelayMs(
  baseDelayMs: number,
  attempt: number,
): number {
  return Math.min(
    baseDelayMs * 2 ** Math.max(0, attempt - 1),
    MAX_RUST_RETRY_DELAY_MS,
  );
}

export interface CoLocatedRustLeaderRef {
  readonly leaderId: string;
  readonly epoch: number;
}

export function hasRustLeaderChanged(
  previous: CoLocatedRustLeaderRef | null,
  leaderId: string,
  epoch: number,
): boolean {
  return (
    previous !== null &&
    (previous.leaderId !== leaderId || previous.epoch !== epoch)
  );
}

export interface CoLocatedRustLeaderChangeEvent {
  readonly role: "leader" | "follower";
  readonly epoch: number;
  readonly leaderId: string;
  /** `true` when this tab promoted or bound after a previous leader/epoch existed (sync must be re-started on the new leader). */
  readonly isFailover: boolean;
}

export interface CreateCoLocatedRustEngineCoordinatorOptions {
  readonly openOptions: CoLocatedEngineOpenOptions;
  readonly createWorker: () => CoLocatedRustDedicatedWorker;
  readonly tabId?: string;
  readonly channelName?: string;
  readonly lockName?: string;
  readonly commandTimeoutMs?: number;
  readonly retryBaseDelayMs?: number;
  readonly locks?: CoLocatedLockManager;
  readonly createBroadcastChannel?: (
    name: string,
  ) => CoLocatedRustBroadcastChannel;
  readonly onStateChange?: (state: EngineWorkerLeaderState) => void;
  readonly onLeaderChange?: (event: CoLocatedRustLeaderChangeEvent) => void;
  readonly onInvalidateSlices?: (sliceKeys: ReadonlyArray<string>) => void;
  readonly onSyncStatus?: (status: EngineWasmSyncStatus) => void;
  readonly onSyncError?: (message: string) => void;
}

export interface CoLocatedRustEngineCoordinator {
  readonly tabId: string;
  start(): void;
  retry(): void;
  getState(): EngineWorkerLeaderState;
  execute(
    command: CoLocatedRustEngineCommand,
  ): Promise<CoLocatedRustEngineResultPayload>;
  subscribePushEvents(handlers: CoLocatedRustWorkerPushHandlers): () => void;
  deleteDatabase(): Promise<void>;
  close(): Promise<void>;
}

export function dirtySlicesForRustCommand(
  command: CoLocatedRustEngineCommand,
  payload?: CoLocatedRustEngineResultPayload,
): ReadonlyArray<string> {
  if (command.method === "saveDocument") {
    const saved = payload?.kind === "documentSaved" ? payload.result : null;
    return dirtyEngineSlicesForMethod(command.method, {
      calendarItemCount: saved?.calendarItemCount,
      contactProjected: saved?.contactProjected,
      documentKind: command.params.documentKind,
    });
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
