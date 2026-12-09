import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import type { CoLocatedRustBroadcastChannel } from "./coLocatedRustCrossTab";
import type { CoLocatedRustEngineResultPayload } from "./coLocatedRustEngineProtocol";
import type {
  CoLocatedRustDedicatedWorker,
  CoLocatedRustEngineCommand,
} from "./coLocatedRustWorkerClient";
import type { EngineWorkerLeaderState } from "./engineWorkerLeaderMachine";
import type {
  CoLocatedEngineOpenOptions,
  CoLocatedLockManager,
} from "./protocol";

export const DEFAULT_RUST_COMMAND_TIMEOUT_MS = 15_000;
export const DEFAULT_RUST_RETRY_BASE_DELAY_MS = 250;
export const MAX_RUST_RETRY_DELAY_MS = 4_000;

export interface CoLocatedRustLeaderRef {
  readonly leaderId: string;
  readonly epoch: number;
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
  deleteDatabase(): Promise<void>;
  close(): Promise<void>;
}
