import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import {
  CoLocatedRustCommandQueue,
  CoLocatedRustLeaderDeleteController,
  CoLocatedRustRetryScheduler,
  CoLocatedRustRoleWaiters,
  executeCoordinatorEffect,
  recordAndEmitLeaderChange,
  runCoordinatorDeleteDatabase,
} from "./coLocatedRustCoordinatorHelpers";
import {
  type CoLocatedRustEngineCoordinator,
  type CoLocatedRustLeaderRef,
  type CreateCoLocatedRustEngineCoordinatorOptions,
  DEFAULT_RUST_COMMAND_TIMEOUT_MS,
  DEFAULT_RUST_RETRY_BASE_DELAY_MS,
  hasRustLeaderChanged,
} from "./coLocatedRustCoordinatorTypes";
import {
  CoLocatedRustCrossTabChannel,
  defaultRustChannelName,
  defaultRustLockName,
  describeRustCoordinatorError,
  resolveDefaultRustChannel,
  validateRustCoordinatorOpenOptions,
} from "./coLocatedRustCrossTab";
import type { CoLocatedRustEngineResultPayload } from "./coLocatedRustEngineProtocol";
import {
  CoLocatedRustPushEventHub,
  dirtySlicesForRustCommand,
} from "./coLocatedRustPushHub";
import {
  type CoLocatedRustEngineCommand,
  CoLocatedRustWorkerClient,
  type CoLocatedRustWorkerPushHandlers,
} from "./coLocatedRustWorkerClient";
import {
  type EngineWorkerLeaderEffect,
  type EngineWorkerLeaderEvent,
  type EngineWorkerLeaderState,
  INITIAL_ENGINE_WORKER_LEADER_STATE,
  transitionEngineWorkerLeader,
} from "./engineWorkerLeaderMachine";
import { type CoLocatedLockManager, resolveDefaultLocks } from "./protocol";

export type {
  CoLocatedRustEngineCoordinator,
  CoLocatedRustLeaderChangeEvent,
  CreateCoLocatedRustEngineCoordinatorOptions,
} from "./coLocatedRustCoordinatorTypes";
export type {
  CoLocatedRustBroadcastChannel,
  CoLocatedRustCrossTabMessage,
} from "./coLocatedRustCrossTab";
export type {
  CoLocatedRustDedicatedWorker,
  CoLocatedRustEngineCommand,
  CoLocatedRustWorkerClientStatus,
  CoLocatedRustWorkerPushHandlers,
} from "./coLocatedRustWorkerClient";

class CoLocatedRustEngineCoordinatorImpl
  implements CoLocatedRustEngineCoordinator
{
  readonly tabId: string;
  private readonly lockName: string;
  private readonly commandTimeoutMs: number;
  private readonly retryScheduler: CoLocatedRustRetryScheduler;
  private readonly locks: CoLocatedLockManager;
  private readonly workerClient: CoLocatedRustWorkerClient;
  private readonly crossTab: CoLocatedRustCrossTabChannel;
  private readonly queue: CoLocatedRustCommandQueue;
  private readonly roleWaiters: CoLocatedRustRoleWaiters;
  private readonly leaderDelete: CoLocatedRustLeaderDeleteController;
  private readonly pushHub: CoLocatedRustPushEventHub;

  private state: EngineWorkerLeaderState = INITIAL_ENGINE_WORKER_LEADER_STATE;
  private lastKnownLeader: CoLocatedRustLeaderRef | null = null;
  private releaseLock: (() => void) | null = null;
  private closePromise: Promise<void> | null = null;

  constructor(
    private readonly options: CreateCoLocatedRustEngineCoordinatorOptions,
  ) {
    validateRustCoordinatorOpenOptions(options.openOptions);
    this.tabId = options.tabId ?? crypto.randomUUID();
    const channelName =
      options.channelName ?? defaultRustChannelName(options.openOptions);
    this.lockName =
      options.lockName ?? defaultRustLockName(options.openOptions);
    this.commandTimeoutMs =
      options.commandTimeoutMs ?? DEFAULT_RUST_COMMAND_TIMEOUT_MS;
    this.retryScheduler = new CoLocatedRustRetryScheduler(
      options.retryBaseDelayMs ?? DEFAULT_RUST_RETRY_BASE_DELAY_MS,
    );
    this.locks = options.locks ?? resolveDefaultLocks();
    this.queue = new CoLocatedRustCommandQueue(this.commandTimeoutMs);
    this.roleWaiters = new CoLocatedRustRoleWaiters(this.commandTimeoutMs);
    this.pushHub = new CoLocatedRustPushEventHub({
      ...(options.onInvalidateSlices
        ? { onInvalidateSlices: options.onInvalidateSlices }
        : {}),
      ...(options.onSyncError ? { onSyncError: options.onSyncError } : {}),
      ...(options.onSyncStatus ? { onSyncStatus: options.onSyncStatus } : {}),
    });
    this.workerClient = new CoLocatedRustWorkerClient(
      options.openOptions,
      options.createWorker,
      this.commandTimeoutMs,
      (reason) => {
        if (this.state.status === "leader") {
          this.dispatchEvent({ reason, type: "WORKER_FAILED" });
        }
      },
      {
        onInvalidateSlices: (sliceKeys) =>
          this.broadcastAndEmitInvalidation(sliceKeys),
        onSyncError: (message) => this.pushHub.emitSyncError(message),
        onSyncStatus: (status) => this.broadcastAndEmitSyncStatus(status),
      },
    );
    this.crossTab = this.createCrossTabChannel(channelName);
    this.leaderDelete = this.createLeaderDeleteController();
  }

  private createCrossTabChannel(
    channelName: string,
  ): CoLocatedRustCrossTabChannel {
    return new CoLocatedRustCrossTabChannel(
      this.tabId,
      channelName,
      this.commandTimeoutMs,
      this.options.createBroadcastChannel ?? resolveDefaultRustChannel,
      {
        onDatabaseDeleted: (_leaderId, epoch) => this.onDatabaseDeleted(epoch),
        onDeleteDatabaseRequest: (requestId, senderId, scopeKey, epoch) =>
          this.leaderDelete.handleForwardedRequest({
            epoch,
            requestId,
            scopeKey,
            senderId,
          }),
        onForwardedCommand: (requestId, senderId, command) => {
          if (this.state.status === "leader") {
            this.crossTab.reply(
              requestId,
              senderId,
              this.executeOnLeader(command),
            );
          }
        },
        onInvalidateSlices: (_leaderId, epoch, sliceKeys) => {
          if (!this.isStaleFollowerEpoch(epoch)) {
            this.pushHub.emitInvalidation(sliceKeys);
          }
        },
        onLeaderClosing: (leaderId, epoch) =>
          this.onLeaderClosing(leaderId, epoch),
        onLeaderPing: () => this.onLeaderPing(),
        onLeaderReady: (leaderId, epoch, scopeKey) =>
          this.onLeaderReady(leaderId, epoch, scopeKey),
        onSyncStatus: (_leaderId, epoch, status) => {
          if (!this.isStaleFollowerEpoch(epoch)) {
            this.pushHub.emitSyncStatus(status);
          }
        },
      },
    );
  }

  private createLeaderDeleteController(): CoLocatedRustLeaderDeleteController {
    return new CoLocatedRustLeaderDeleteController({
      clearSecrets: () => this.workerClient.clearSecrets(),
      close: () => this.close(),
      deleteWorkerDatabase: () => this.workerClient.deleteDatabase(),
      describeError: describeRustCoordinatorError,
      expectedScopeKey: this.options.openOptions.scopeKey,
      getLeaderEpoch: () =>
        this.state.status === "leader" ? this.state.epoch : null,
      hasWorker: () => this.workerClient.hasWorker(),
      onDatabaseDeletedLocal: (epoch) => {
        this.lastKnownLeader = null;
        this.dispatchEvent({ leaderEpoch: epoch, type: "DATABASE_DELETED" });
      },
      postDatabaseDeleted: (epoch) =>
        this.crossTab.post({
          epoch,
          leaderId: this.tabId,
          type: "database-deleted",
        }),
      postReply: (requestId, targetId, result) =>
        this.crossTab.postReply(requestId, targetId, result),
    });
  }

  start(): void {
    if (this.state.status !== "idle") return;
    this.crossTab.ensureOpen();
    this.dispatchEvent({ type: "START" });
  }

  retry(): void {
    if (this.state.status !== "failed") return;
    this.crossTab.ensureOpen();
    this.dispatchEvent({ type: "RETRY" });
  }

  getState(): EngineWorkerLeaderState {
    return this.state;
  }

  execute(
    command: CoLocatedRustEngineCommand,
  ): Promise<CoLocatedRustEngineResultPayload> {
    if (this.state.status === "closed" || this.state.status === "closing") {
      return Promise.reject(
        new Error("Co-located Rust engine coordinator is closed."),
      );
    }
    if (this.state.status === "failed") {
      return Promise.reject(
        new Error(
          `Co-located Rust engine coordinator failed: ${this.state.reason}`,
        ),
      );
    }
    if (this.state.status === "idle") this.start();
    if (this.state.status === "leader" && this.workerClient.isReady()) {
      return this.executeOnLeader(command);
    }
    if (this.state.status === "follower" && this.state.leaderId !== null) {
      return this.crossTab.forward(command);
    }
    return this.queue.enqueue(command);
  }

  subscribePushEvents(handlers: CoLocatedRustWorkerPushHandlers): () => void {
    return this.pushHub.subscribe(handlers);
  }

  deleteDatabase(): Promise<void> {
    return runCoordinatorDeleteDatabase({
      close: () => this.close(),
      deleteAsLeader: () => this.leaderDelete.run(),
      forwardDelete: (scopeKey, epoch) =>
        this.crossTab.forwardDeleteDatabase(scopeKey, epoch),
      getState: () => this.state,
      hasWorker: () => this.workerClient.hasWorker(),
      roleWaiters: this.roleWaiters,
      scopeKey: this.options.openOptions.scopeKey,
      start: () => this.start(),
    });
  }

  close(): Promise<void> {
    this.closePromise ??= this.performClose();
    return this.closePromise;
  }

  terminateNow(): void {
    if (this.state.status === "closed") return;
    this.closePromise = Promise.resolve();
    this.workerClient.clearSecrets();
    void this.workerClient.stop(true);
    this.dispatchEvent({ type: "CLOSE" });
    this.crossTab.close();
    this.pushHub.clear();
  }

  private async performClose(): Promise<void> {
    if (this.state.status === "closed") return;
    try {
      if (this.state.status === "leader") {
        this.dispatchEvent({ type: "BEGIN_CLOSE" });
        if (this.workerClient.hasWorker()) await this.workerClient.stop(false);
      }
    } finally {
      this.workerClient.clearSecrets();
      this.dispatchEvent({ type: "CLOSE" });
      this.crossTab.close();
      this.pushHub.clear();
    }
  }

  private async executeOnLeader(
    command: CoLocatedRustEngineCommand,
  ): Promise<CoLocatedRustEngineResultPayload> {
    const payload = await this.workerClient.runCommand(command);
    const dirtySlices = dirtySlicesForRustCommand(command, payload);
    if (dirtySlices.length > 0 && this.state.status === "leader") {
      this.broadcastAndEmitInvalidation(dirtySlices);
    }
    return payload;
  }

  private broadcastAndEmitInvalidation(sliceKeys: ReadonlyArray<string>): void {
    if (sliceKeys.length === 0) return;
    this.pushHub.emitInvalidation(sliceKeys);
    if (this.state.status !== "leader") return;
    this.crossTab.post({
      epoch: this.state.epoch,
      leaderId: this.tabId,
      sliceKeys,
      type: "invalidate-slices",
    });
  }

  private broadcastAndEmitSyncStatus(status: EngineWasmSyncStatus): void {
    this.pushHub.emitSyncStatus(status);
    if (this.state.status !== "leader") return;
    this.crossTab.post({
      epoch: this.state.epoch,
      leaderId: this.tabId,
      status,
      type: "sync-status",
    });
  }

  private flushQueued(): void {
    if (this.state.status === "leader" && this.workerClient.isReady()) {
      this.queue.flush((command) => this.executeOnLeader(command));
      return;
    }
    if (this.state.status === "follower" && this.state.leaderId !== null) {
      this.queue.flush((command) => this.crossTab.forward(command));
    }
  }

  private onLeaderPing(): void {
    if (this.state.status !== "leader" || !this.workerClient.isReady()) return;
    this.crossTab.post({
      epoch: this.state.epoch,
      leaderId: this.tabId,
      scopeKey: this.options.openOptions.scopeKey,
      type: "leader-ready",
    });
  }

  private onLeaderReady(
    leaderId: string,
    leaderEpoch: number,
    scopeKey: string,
  ): void {
    if (scopeKey !== this.options.openOptions.scopeKey) {
      this.dispatchEvent({
        reason: `Database "${this.options.openOptions.dbName}" is already open under a different scopeKey.`,
        type: "SCOPE_CONFLICT",
      });
      return;
    }
    const previousLeader = this.lastKnownLeader;
    this.dispatchEvent({
      latestRevision: 0,
      leaderEpoch,
      leaderId,
      type: "LEADER_ANNOUNCED",
    });
    if (
      this.state.status === "follower" &&
      this.state.leaderId === leaderId &&
      (previousLeader === null ||
        hasRustLeaderChanged(previousLeader, leaderId, leaderEpoch))
    ) {
      this.emitLeaderChange("follower", leaderEpoch, leaderId);
    }
    this.flushQueued();
  }

  private onLeaderClosing(leaderId: string, epoch: number): void {
    if (
      this.state.status === "follower" &&
      this.state.leaderId === leaderId &&
      epoch >= this.state.leaderEpoch
    ) {
      this.dispatchEvent({ type: "LEADER_LOST" });
    }
  }

  private isStaleFollowerEpoch(epoch: number): boolean {
    return this.state.status === "follower" && epoch < this.state.leaderEpoch;
  }

  private onDatabaseDeleted(epoch: number): void {
    if (this.isStaleFollowerEpoch(epoch)) return;
    this.lastKnownLeader = null;
    this.dispatchEvent({ leaderEpoch: epoch, type: "DATABASE_DELETED" });
  }

  private runEffect(effect: EngineWorkerLeaderEffect): void {
    executeCoordinatorEffect(effect, {
      announceClosing: (epoch) =>
        this.crossTab.post({
          epoch,
          leaderId: this.tabId,
          type: "leader-closing",
        }),
      cancelRetry: () => this.retryScheduler.cancel(),
      failForwarded: (reason) => this.crossTab.failAll(reason),
      failPending: (reason) => {
        this.crossTab.failAll(reason);
        this.queue.failAll(reason);
        this.roleWaiters.failAll(reason);
      },
      pingLeader: () =>
        this.crossTab.post({ senderId: this.tabId, type: "leader-ping" }),
      releaseLeaderLock: () => {
        const release = this.releaseLock;
        this.releaseLock = null;
        release?.();
      },
      requestLeaderLock: (epoch) => this.requestLeaderLock(epoch),
      scheduleRetry: (attempt, epoch) =>
        this.retryScheduler.schedule(attempt, () => {
          if (this.state.status === "failed" && this.state.epoch === epoch) {
            this.retry();
          }
        }),
      startWorker: (epoch) => this.startWorkerForEpoch(epoch),
      stopWorker: () => {
        void this.workerClient.stop(true);
      },
    });
  }

  private requestLeaderLock(requestEpoch: number): void {
    void this.locks.request(this.lockName, async () => {
      const canPromote =
        (this.state.status === "electing" ||
          this.state.status === "follower") &&
        this.state.epoch === requestEpoch;
      if (!canPromote) return;
      await new Promise<void>((resolve) => {
        this.releaseLock = resolve;
        this.dispatchEvent({ type: "LOCK_ACQUIRED" });
      });
    });
  }

  private startWorkerForEpoch(epoch: number): void {
    try {
      this.workerClient.start(() => {
        if (this.state.status !== "leader" || this.state.epoch !== epoch) {
          return;
        }
        this.crossTab.post({
          epoch,
          leaderId: this.tabId,
          scopeKey: this.options.openOptions.scopeKey,
          type: "leader-ready",
        });
        this.emitLeaderChange("leader", epoch, this.tabId);
        this.flushQueued();
      });
    } catch (error: unknown) {
      if (this.state.status !== "leader" || this.state.epoch !== epoch) return;
      this.dispatchEvent({
        reason: describeRustCoordinatorError(error),
        type: "WORKER_FAILED",
      });
    }
  }

  private emitLeaderChange(
    role: "leader" | "follower",
    epoch: number,
    leaderId: string,
  ): void {
    this.lastKnownLeader = recordAndEmitLeaderChange(
      this.lastKnownLeader,
      role,
      epoch,
      leaderId,
      this.options.onLeaderChange,
    );
  }

  private dispatchEvent(event: EngineWorkerLeaderEvent): void {
    const previous = this.state;
    const transition = transitionEngineWorkerLeader(this.state, event);
    this.state = transition.state;
    if (this.state !== previous) {
      this.options.onStateChange?.(this.state);
      this.roleWaiters.notify(this.state);
    }
    for (const effect of transition.effects) {
      this.runEffect(effect);
    }
  }
}

/**
 * Multi-tab Web Locks + `BroadcastChannel` coordinator for `/engine-worker.js`,
 * ensuring one leader tab holds OPFS SQLite + blob pack handles per `dbName`.
 */
export function createCoLocatedRustEngineCoordinator(
  options: CreateCoLocatedRustEngineCoordinatorOptions,
): CoLocatedRustEngineCoordinator {
  return new CoLocatedRustEngineCoordinatorImpl(options);
}
