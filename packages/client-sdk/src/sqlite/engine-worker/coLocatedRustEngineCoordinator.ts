import {
  CoLocatedRustCommandQueue,
  type CoLocatedRustLeaderDeleteController,
  CoLocatedRustRoleWaiters,
  createCoordinatorDeleteController,
  executeCoordinatorEffect,
  leaderScopeConflict,
  otherEngineAnnounced,
  recordAndEmitLeaderChange,
  runCoordinatorDeleteDatabase,
} from "./coLocatedRustCoordinatorHelpers";
import {
  type CoLocatedRustEngineCoordinator,
  type CoLocatedRustLeaderRef,
  type CreateCoLocatedRustEngineCoordinatorOptions,
  DEFAULT_RUST_COMMAND_TIMEOUT_MS,
  hasRustLeaderChanged,
  resolveRustOpenTimeoutMs,
} from "./coLocatedRustCoordinatorTypes";
import {
  buildCoordinatorCrossTabHandlers,
  CoLocatedRustCrossTabChannel,
  defaultRustChannelName,
  defaultRustLockName,
  describeRustCoordinatorError,
  resolveDefaultRustChannel,
  validateRustCoordinatorOpenOptions,
} from "./coLocatedRustCrossTab";
import type {
  CoLocatedRustLeaderAnnouncement,
  CoLocatedRustLeaderNews,
} from "./coLocatedRustCrossTabMessages";
import {
  CoLocatedRustPushEventHub,
  createCoordinatorWorkerPushHandlers,
  dirtySlicesForRustCommand,
  pickCoLocatedPushHandlers,
} from "./coLocatedRustPushHub";
import {
  type CoLocatedRustEngineCommand,
  CoLocatedRustWorkerClient,
  type CoLocatedRustWorkerPushHandlers,
} from "./coLocatedRustWorkerClient";
import { coordinatorFailed, noEngineError } from "./engineLostError";
import {
  type EngineWorkerLeaderEffect,
  type EngineWorkerLeaderEvent,
  type EngineWorkerLeaderState,
  INITIAL_ENGINE_WORKER_LEADER_STATE,
  isAwaitingLeaderLock,
  transitionEngineWorkerLeader,
} from "./engineWorkerLeaderMachine";
import {
  createLoroLifetimeEpochController,
  type LoroLifetimeEpochController,
} from "./loro-lifetime/loroHostLifetime";
import { type CoLocatedLockManager, resolveDefaultLocks } from "./protocol";
import type { CoLocatedRustEngineResultPayload } from "./protocol/coLocatedRustEngineProtocol";
import { CoLocatedRustRetryScheduler } from "./sync/coLocatedRustRetryScheduler";

export type {
  CoLocatedRustEngineCoordinator,
  CoLocatedRustLeaderChangeEvent,
  CreateCoLocatedRustEngineCoordinatorOptions,
} from "./coLocatedRustCoordinatorTypes";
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
  private readonly loroLifetime: LoroLifetimeEpochController;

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
    const openTimeoutMs = resolveRustOpenTimeoutMs(options);
    this.retryScheduler = new CoLocatedRustRetryScheduler(options);
    this.locks = options.locks ?? resolveDefaultLocks();
    this.queue = new CoLocatedRustCommandQueue(openTimeoutMs);
    this.roleWaiters = new CoLocatedRustRoleWaiters(this.commandTimeoutMs);
    this.pushHub = new CoLocatedRustPushEventHub(
      pickCoLocatedPushHandlers(options),
    );
    this.loroLifetime = createLoroLifetimeEpochController({
      dbName: options.openOptions.dbName,
      persistence: options.openOptions.persistence,
      ...options.loroLifetime,
    });
    this.workerClient = new CoLocatedRustWorkerClient(
      options.openOptions,
      options.createWorker,
      this.commandTimeoutMs,
      (reason) => {
        this.loroLifetime.markCrashed();
        this.dispatchEvent({ reason, type: "WORKER_FAILED" });
      },
      createCoordinatorWorkerPushHandlers(
        this.pushHub,
        (sliceKeys) => this.broadcastAndEmitInvalidation(sliceKeys),
        (organizationId) => {
          this.pushHub.emitPaymentRequired(organizationId);
          this.postAsLeader({ organizationId, type: "payment-required" });
        },
        (status) => {
          this.pushHub.emitSyncStatus(status);
          this.postAsLeader({ status, type: "sync-status" });
        },
      ),
      openTimeoutMs,
    );
    this.crossTab = this.createCrossTabChannel(channelName);
    this.leaderDelete = createCoordinatorDeleteController({
      clearSecrets: () => this.workerClient.clearSecrets(),
      close: () => this.close(),
      deleteWorkerDatabase: () => this.workerClient.deleteDatabase(),
      describeError: describeRustCoordinatorError,
      expectedScopeKey: this.options.openOptions.scopeKey,
      getState: () => this.state,
      hasWorker: () => this.workerClient.hasWorker(),
      onDatabaseDeletedLocal: (epoch) => this.handleDatabaseDeleted(epoch),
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

  private createCrossTabChannel(
    channelName: string,
  ): CoLocatedRustCrossTabChannel {
    return new CoLocatedRustCrossTabChannel(
      this.tabId,
      channelName,
      this.options.engineId,
      this.commandTimeoutMs,
      this.options.createBroadcastChannel ?? resolveDefaultRustChannel,
      buildCoordinatorCrossTabHandlers({
        executeOnLeader: (cmd, onTrapped) =>
          this.executeOnLeader(cmd, onTrapped),
        getReply: () => (reqId, senderId, run) =>
          this.crossTab.reply(reqId, senderId, run),
        handleDatabaseDeleted: (epoch) =>
          this.handleDatabaseDeleted(epoch, true),
        handleDeleteDatabaseRequest: (requestId, senderId, scopeKey, epoch) =>
          this.leaderDelete.handleForwardedRequest({
            epoch,
            requestId,
            scopeKey,
            senderId,
          }),
        ignoresLeader: (epoch) => this.ignoresLeader(epoch),
        isLeader: () => this.state.status === "leader",
        onInvalidateSlices: (keys) => this.pushHub.emitInvalidation(keys),
        onLeaderClosing: (id, epoch) => this.onLeaderClosing(id, epoch),
        onLeaderPing: () => this.onLeaderPing(),
        onLeaderReady: (leader) => this.onLeaderReady(leader),
        onOtherEngineLeader: (leader) =>
          this.dispatchEvent(otherEngineAnnounced(this.options, leader)),
        onPaymentRequired: (orgId) => this.pushHub.emitPaymentRequired(orgId),
        onSyncStatus: (status) => this.pushHub.emitSyncStatus(status),
      }),
    );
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
      return Promise.reject(coordinatorFailed(this.state));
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

  async deleteDatabase(): Promise<void> {
    await runCoordinatorDeleteDatabase({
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
    this.loroLifetime.clearScope();
  }

  close(): Promise<void> {
    this.closePromise ??= this.performClose();
    return this.closePromise;
  }

  terminateNow(): void {
    if (this.state.status === "closed") return;
    this.closePromise = Promise.resolve();
    this.loroLifetime.markCleanExit();
    this.workerClient.clearSecrets();
    void this.workerClient.stop(true);
    this.dispatchEvent({ type: "CLOSE" });
    this.crossTab.close();
    this.pushHub.clear();
  }

  private async performClose(): Promise<void> {
    if (this.state.status === "closed") return;
    try {
      this.loroLifetime.markCleanExit();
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
    onTrapped?: (error: string) => void,
  ): Promise<CoLocatedRustEngineResultPayload> {
    const payload = await this.loroLifetime.runCommand(command, (enriched) =>
      this.workerClient.runCommand(enriched, onTrapped),
    );
    const dirtySlices = dirtySlicesForRustCommand(command, payload);
    if (dirtySlices.length > 0 && this.state.status === "leader") {
      this.broadcastAndEmitInvalidation(dirtySlices);
    }
    return payload;
  }

  private broadcastAndEmitInvalidation(sliceKeys: ReadonlyArray<string>): void {
    if (sliceKeys.length === 0) return;
    this.pushHub.emitInvalidation(sliceKeys);
    this.postAsLeader({ sliceKeys, type: "invalidate-slices" });
  }

  private postAsLeader(message: CoLocatedRustLeaderNews): void {
    if (this.state.status !== "leader") return;
    this.crossTab.post({
      ...message,
      epoch: this.state.epoch,
      leaderId: this.tabId,
    });
  }

  private flushQueued(): void {
    if (this.state.status === "leader" && this.workerClient.isReady()) {
      this.queue.flush((command) => this.executeOnLeader(command));
    } else if (
      this.state.status === "follower" &&
      this.state.leaderId !== null
    ) {
      this.queue.flush((command) => this.crossTab.forward(command));
    }
  }

  private onLeaderPing(): void {
    if (this.state.status === "leader" && this.workerClient.isReady()) {
      this.announceLeader(this.state.epoch);
    }
  }

  private announceLeader(epoch: number): void {
    this.crossTab.post({
      epoch,
      leaderId: this.tabId,
      scopeKey: this.options.openOptions.scopeKey,
      type: "leader-ready",
    });
  }

  private onLeaderReady(leader: CoLocatedRustLeaderAnnouncement): void {
    const conflict = leaderScopeConflict(this.options, leader.scopeKey);
    if (conflict) {
      this.dispatchEvent(conflict);
      return;
    }
    const { epoch: leaderEpoch, leaderId } = leader;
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

  private ignoresLeader(epoch: number): boolean {
    return (
      this.state.status === "other-engine" ||
      (this.state.status === "follower" && epoch < this.state.leaderEpoch)
    );
  }

  private handleDatabaseDeleted(epoch: number, emitRestart = false): void {
    const hadEngine = this.lastKnownLeader !== null;
    this.lastKnownLeader = null;
    this.dispatchEvent({ leaderEpoch: epoch, type: "DATABASE_DELETED" });
    if (emitRestart && hadEngine) this.resetForReplacedEngine();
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
        this.queue.failAll(noEngineError(this.state, reason));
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
          if (this.state.status === "failed" && this.state.epoch === epoch)
            this.retry();
        }),
      requestWorkerAgain: () => this.workerClient.requestAgain(),
      startWorker: (epoch) => this.startWorkerForEpoch(epoch),
      stopWorker: () => {
        this.loroLifetime.markCleanExit();
        void this.workerClient.stop(true);
      },
      watchWorkerLoad: (epoch) =>
        this.retryScheduler.watchWorkerLoad(() =>
          this.dispatchEvent({ epoch, type: "WORKER_LOAD_OVERDUE" }),
        ),
    });
  }

  private requestLeaderLock(requestEpoch: number): void {
    void this.locks.request(this.lockName, async () => {
      const canPromote =
        isAwaitingLeaderLock(this.state) && this.state.epoch === requestEpoch;
      if (!canPromote) return;
      await new Promise<void>((resolve) => {
        this.releaseLock = resolve;
        this.dispatchEvent({ type: "LOCK_ACQUIRED" });
      });
    });
  }

  private startWorkerForEpoch(epoch: number): void {
    this.loroLifetime.startEpoch();
    this.workerClient.start(
      () => {
        if (this.state.status !== "leader" || this.state.epoch !== epoch) {
          return;
        }
        this.retryScheduler.scheduleSettled(() =>
          this.dispatchEvent({ epoch, type: "WORKER_SETTLED" }),
        );
        this.announceLeader(epoch);
        this.emitLeaderChange("leader", epoch, this.tabId);
        this.flushQueued();
      },
      () => this.dispatchEvent({ epoch, type: "WORKER_LOADED" }),
    );
  }

  private resetForReplacedEngine(): void {
    this.queue.failSessionCommands();
    this.pushHub.emitEngineRestart();
  }

  private emitLeaderChange(
    role: "leader" | "follower",
    epoch: number,
    leaderId: string,
  ): void {
    this.lastKnownLeader = recordAndEmitLeaderChange(
      this.lastKnownLeader,
      { epoch, leaderId, role },
      this.options.onLeaderChange,
      () => this.resetForReplacedEngine(),
    );
  }

  private dispatchEvent(event: EngineWorkerLeaderEvent): void {
    const previous = this.state;
    const transition = transitionEngineWorkerLeader(this.state, event);
    this.state = transition.state;
    if (this.state !== previous) {
      this.queue.setHeld(this.state.status === "other-engine");
      this.options.onStateChange?.(this.state);
      this.roleWaiters.notify(this.state);
    }
    for (const effect of transition.effects) {
      this.runEffect(effect);
    }
  }
}

/** Multi-tab Web Locks + `BroadcastChannel` coordinator for `/engine-worker.js`. */
export function createCoLocatedRustEngineCoordinator(
  options: CreateCoLocatedRustEngineCoordinatorOptions,
): CoLocatedRustEngineCoordinator {
  return new CoLocatedRustEngineCoordinatorImpl(options);
}
