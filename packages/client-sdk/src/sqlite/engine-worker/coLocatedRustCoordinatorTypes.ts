import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import type { CoLocatedRustBroadcastChannel } from "./coLocatedRustCrossTabMessages";
import type { CoLocatedRustEngineResultPayload } from "./coLocatedRustEngineProtocol";
import type { EngineHttpMetricEvent } from "./coLocatedRustSyncHttp";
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
const DEFAULT_RUST_OPEN_TIMEOUT_MS = 45_000;
export const DEFAULT_RUST_RETRY_BASE_DELAY_MS = 250;

export function resolveRustOpenTimeoutMs(options: {
  readonly commandTimeoutMs?: number;
  readonly openTimeoutMs?: number;
}): number {
  return (
    options.openTimeoutMs ??
    options.commandTimeoutMs ??
    DEFAULT_RUST_OPEN_TIMEOUT_MS
  );
}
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
  /**
   * Names the engine that `createWorker` starts. A tab neither uses nor serves
   * another one. Without it, every tab counts as having the same engine.
   */
  readonly engineId?: string;
  readonly tabId?: string;
  readonly channelName?: string;
  readonly lockName?: string;
  readonly commandTimeoutMs?: number;
  readonly openTimeoutMs?: number;
  readonly retryBaseDelayMs?: number;
  readonly locks?: CoLocatedLockManager;
  readonly createBroadcastChannel?: (
    name: string,
  ) => CoLocatedRustBroadcastChannel;
  readonly onStateChange?: (state: EngineWorkerLeaderState) => void;
  readonly onLeaderChange?: (event: CoLocatedRustLeaderChangeEvent) => void;
  readonly onEngineRestart?: () => void;
  readonly onHttpMetric?: (event: EngineHttpMetricEvent) => void;
  readonly onInvalidateSlices?: (sliceKeys: ReadonlyArray<string>) => void;
  readonly onSyncStatus?: (status: EngineWasmSyncStatus) => void;
  readonly onSyncError?: (message: string) => void;
  readonly onSyncTrace?: (message: string) => void;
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
  terminateNow?(): void;
}
