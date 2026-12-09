import {
  CoLocatedCommandQueue,
  CoLocatedCrossTabChannel,
} from "./coLocatedCrossTabChannel";
import { CoLocatedWorkerClient } from "./coLocatedWorkerClient";
import {
  type EngineWorkerLeaderEffect,
  type EngineWorkerLeaderEvent,
  type EngineWorkerLeaderState,
  INITIAL_ENGINE_WORKER_LEADER_STATE,
  transitionEngineWorkerLeader,
} from "./engineWorkerLeaderMachine";
import {
  type CoLocatedCheckpointEntry,
  type CoLocatedCommandResult,
  type CoLocatedDomainCommand,
  type CoLocatedEngineCoordinator,
  type CoLocatedLockManager,
  type CreateCoLocatedEngineCoordinatorOptions,
  resolveDefaultChannel,
  resolveDefaultLocks,
} from "./protocol";

export type {
  CoLocatedBroadcastChannel,
  CoLocatedDedicatedWorker,
  CoLocatedEngineCoordinator,
  CoLocatedLockManager,
  CreateCoLocatedEngineCoordinatorOptions,
} from "./protocol";

const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;
const MAX_RETRY_DELAY_MS = 4_000;

function isFilteredQuery(command: CoLocatedDomainCommand): boolean {
  return (
    command.method === "querySnapshot" &&
    command.keyPrefix !== undefined &&
    command.keyPrefix.length > 0
  );
}

function describeError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

class CoLocatedEngineCoordinatorImpl implements CoLocatedEngineCoordinator {
  readonly tabId: string;
  private readonly lockName: string;
  private readonly commandTimeoutMs: number;
  private readonly retryBaseDelayMs: number;
  private readonly locks: CoLocatedLockManager;
  private readonly workerClient: CoLocatedWorkerClient;
  private readonly crossTab: CoLocatedCrossTabChannel;
  private readonly queue: CoLocatedCommandQueue;

  private state: EngineWorkerLeaderState = INITIAL_ENGINE_WORKER_LEADER_STATE;
  private latestSnapshot: CoLocatedCommandResult | null = null;
  private releaseLock: (() => void) | null = null;
  private closePromise: Promise<void> | null = null;
  private retryTimerId: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly options: CreateCoLocatedEngineCoordinatorOptions,
  ) {
    this.tabId = options.tabId ?? crypto.randomUUID();
    const channelName =
      options.channelName ??
      `tearleads-co-located-engine:${options.openOptions.dbName}`;
    this.lockName =
      options.lockName ??
      `tearleads-co-located-engine-lock:${options.openOptions.dbName}`;
    this.commandTimeoutMs =
      options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.retryBaseDelayMs =
      options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.locks = options.locks ?? resolveDefaultLocks();
    this.queue = new CoLocatedCommandQueue(this.commandTimeoutMs);
    this.workerClient = new CoLocatedWorkerClient(
      options.openOptions,
      options.createWorker,
      this.commandTimeoutMs,
      (reason) => {
        if (this.state.status === "leader") {
          this.dispatchEvent({ reason, type: "WORKER_FAILED" });
        }
      },
    );
    this.crossTab = new CoLocatedCrossTabChannel(
      this.tabId,
      channelName,
      this.commandTimeoutMs,
      options.createBroadcastChannel ?? resolveDefaultChannel,
      {
        onDatabaseDeleted: (_leaderId, epoch) => this.onDatabaseDeleted(epoch),
        onForwardedCommand: (requestId, senderId, command) =>
          this.onForwardedCommand(requestId, senderId, command),
        onLeaderClosing: (leaderId, epoch) =>
          this.onLeaderClosing(leaderId, epoch),
        onLeaderPing: () => this.onLeaderPing(),
        onLeaderReady: (leaderId, epoch, latestRevision) =>
          this.onLeaderReady(leaderId, epoch, latestRevision),
        onReplySnapshot: (result) => this.recordSnapshot(result),
        onSnapshot: (_leaderId, epoch, result) =>
          this.onRemoteSnapshot(epoch, result),
      },
    );
  }

  start(): void {
    if (this.state.status !== "idle") {
      return;
    }
    this.crossTab.ensureOpen();
    this.dispatchEvent({ type: "START" });
  }

  retry(): void {
    if (this.state.status !== "failed") {
      return;
    }
    this.crossTab.ensureOpen();
    this.dispatchEvent({ type: "RETRY" });
  }

  getState(): EngineWorkerLeaderState {
    return this.state;
  }

  getLatestSnapshot(): CoLocatedCommandResult | null {
    return this.latestSnapshot;
  }

  ensureSchema(): Promise<CoLocatedCommandResult> {
    return this.execute({ method: "ensureSchema" });
  }

  upsertCheckpoints(
    entries: ReadonlyArray<CoLocatedCheckpointEntry>,
  ): Promise<CoLocatedCommandResult> {
    return this.execute({ entries, method: "upsertCheckpoints" });
  }

  querySnapshot(keyPrefix?: string): Promise<CoLocatedCommandResult> {
    return this.execute({
      ...(keyPrefix !== undefined ? { keyPrefix } : {}),
      method: "querySnapshot",
    });
  }

  deleteCheckpoint(key: string): Promise<CoLocatedCommandResult> {
    return this.execute({ key, method: "deleteCheckpoint" });
  }

  execute(command: CoLocatedDomainCommand): Promise<CoLocatedCommandResult> {
    if (this.state.status === "closed" || this.state.status === "closing") {
      return Promise.reject(
        new Error("Co-located engine coordinator is closed."),
      );
    }
    if (this.state.status === "failed") {
      return Promise.reject(
        new Error(`Co-located engine coordinator failed: ${this.state.reason}`),
      );
    }
    if (this.state.status === "idle") {
      this.start();
    }
    if (this.state.status === "leader" && this.workerClient.isReady()) {
      return this.executeOnLeader(command);
    }
    if (this.state.status === "follower" && this.state.leaderId !== null) {
      return this.crossTab.forward(command);
    }
    return this.queue.enqueue(command);
  }

  async deleteDatabase(): Promise<void> {
    if (this.state.status !== "leader" || !this.workerClient.hasWorker()) {
      throw new Error(
        "deleteDatabase() can only be called on the active leader tab.",
      );
    }
    const deleteEpoch = this.state.epoch;
    await this.workerClient.deleteDatabase();
    this.latestSnapshot = null;
    this.dispatchEvent({ leaderEpoch: deleteEpoch, type: "DATABASE_DELETED" });
    this.crossTab.post({
      epoch: deleteEpoch,
      leaderId: this.tabId,
      type: "database-deleted",
    });
    await this.close();
  }

  close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closePromise = this.performClose();
    return this.closePromise;
  }

  private async performClose(): Promise<void> {
    if (this.state.status === "closed") {
      return;
    }
    const wasLeader = this.state.status === "leader";
    if (wasLeader) {
      this.dispatchEvent({ type: "BEGIN_CLOSE" });
      if (this.workerClient.hasWorker()) {
        await this.workerClient.stop(false);
      }
    }
    this.dispatchEvent({ type: "CLOSE" });
    this.crossTab.close();
  }

  private recordSnapshot(
    result: CoLocatedCommandResult,
    forceReplace = false,
  ): void {
    const isNewer =
      forceReplace ||
      this.latestSnapshot === null ||
      result.revision > this.latestSnapshot.revision;
    if (!isNewer) {
      return;
    }
    this.latestSnapshot = result;
    this.dispatchEvent({
      ...(forceReplace ? { forceReplace: true } : {}),
      revision: result.revision,
      type: "SNAPSHOT_OBSERVED",
    });
    this.options.onSnapshot?.(result);
  }

  private async executeOnLeader(
    command: CoLocatedDomainCommand,
  ): Promise<CoLocatedCommandResult> {
    const result = await this.workerClient.runCommand(command);
    if (!isFilteredQuery(command)) {
      this.recordSnapshot(result);
    }
    if (result.dirtySlices.length > 0 && this.state.status === "leader") {
      this.crossTab.post({
        epoch: this.state.epoch,
        leaderId: this.tabId,
        result,
        type: "snapshot",
      });
    }
    return result;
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
    if (this.state.status === "leader" && this.workerClient.isReady()) {
      this.crossTab.post({
        epoch: this.state.epoch,
        latestRevision: this.state.latestRevision,
        leaderId: this.tabId,
        type: "leader-ready",
      });
    }
  }

  private onLeaderReady(
    leaderId: string,
    leaderEpoch: number,
    latestRevision: number,
  ): void {
    this.dispatchEvent({
      latestRevision,
      leaderEpoch,
      leaderId,
      type: "LEADER_ANNOUNCED",
    });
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

  private onRemoteSnapshot(
    epoch: number,
    result: CoLocatedCommandResult,
  ): void {
    if (this.state.status === "follower" && epoch < this.state.leaderEpoch) {
      return;
    }
    this.recordSnapshot(result);
  }

  private onDatabaseDeleted(epoch: number): void {
    if (this.state.status === "follower" && epoch < this.state.leaderEpoch) {
      return;
    }
    this.latestSnapshot = null;
    this.dispatchEvent({ leaderEpoch: epoch, type: "DATABASE_DELETED" });
  }

  private onForwardedCommand(
    requestId: string,
    senderId: string,
    command: CoLocatedDomainCommand,
  ): void {
    if (this.state.status !== "leader") {
      return;
    }
    void this.executeOnLeader(command).then(
      (result) => {
        this.crossTab.post({
          ok: true,
          requestId,
          result,
          targetId: senderId,
          type: "reply",
        });
      },
      (error: unknown) => {
        this.crossTab.post({
          error: describeError(error),
          ok: false,
          requestId,
          targetId: senderId,
          type: "reply",
        });
      },
    );
  }

  private runEffect(effect: EngineWorkerLeaderEffect): void {
    switch (effect.type) {
      case "REQUEST_LEADER_LOCK":
        this.requestLeaderLock(effect.epoch);
        return;
      case "PING_LEADER":
        this.crossTab.post({ senderId: this.tabId, type: "leader-ping" });
        return;
      case "START_WORKER":
        this.startWorkerForEpoch(effect.epoch);
        return;
      case "STOP_WORKER":
        void this.workerClient.stop(true);
        return;
      case "ANNOUNCE_CLOSING":
        this.crossTab.post({
          epoch: effect.epoch,
          leaderId: this.tabId,
          type: "leader-closing",
        });
        return;
      case "RELEASE_LEADER_LOCK": {
        const release = this.releaseLock;
        this.releaseLock = null;
        release?.();
        return;
      }
      case "SCHEDULE_RETRY":
        this.scheduleRetry(effect.epoch, effect.attempt);
        return;
      case "CANCEL_RETRY":
        this.cancelRetry();
        return;
      case "FAIL_FORWARDED_COMMANDS":
        this.crossTab.failAll(effect.reason);
        return;
      case "FAIL_PENDING_COMMANDS":
        this.crossTab.failAll(effect.reason);
        this.queue.failAll(effect.reason);
    }
  }

  private requestLeaderLock(requestEpoch: number): void {
    void this.locks.request(this.lockName, async () => {
      const canPromote =
        (this.state.status === "electing" &&
          this.state.epoch === requestEpoch) ||
        (this.state.status === "follower" && this.state.epoch === requestEpoch);
      if (!canPromote) {
        return;
      }
      await new Promise<void>((resolve) => {
        this.releaseLock = resolve;
        this.dispatchEvent({ type: "LOCK_ACQUIRED" });
      });
    });
  }

  private startWorkerForEpoch(epoch: number): void {
    try {
      this.workerClient.start((schemaResult) => {
        if (this.state.status !== "leader" || this.state.epoch !== epoch) {
          return;
        }
        this.recordSnapshot(schemaResult, true);
        this.crossTab.post({
          epoch,
          latestRevision: schemaResult.revision,
          leaderId: this.tabId,
          type: "leader-ready",
        });
        this.flushQueued();
      });
    } catch (error: unknown) {
      if (this.state.status === "leader" && this.state.epoch === epoch) {
        this.dispatchEvent({
          reason: describeError(error),
          type: "WORKER_FAILED",
        });
      }
    }
  }

  private scheduleRetry(epoch: number, attempt: number): void {
    this.cancelRetry();
    const delayMs = Math.min(
      this.retryBaseDelayMs * 2 ** Math.max(0, attempt - 1),
      MAX_RETRY_DELAY_MS,
    );
    this.retryTimerId = setTimeout(() => {
      this.retryTimerId = null;
      if (this.state.status === "failed" && this.state.epoch === epoch) {
        this.retry();
      }
    }, delayMs);
  }

  private cancelRetry(): void {
    if (this.retryTimerId !== null) {
      clearTimeout(this.retryTimerId);
      this.retryTimerId = null;
    }
  }

  private dispatchEvent(event: EngineWorkerLeaderEvent): void {
    const previous = this.state;
    const transition = transitionEngineWorkerLeader(this.state, event);
    this.state = transition.state;
    if (this.state !== previous) {
      this.options.onStateChange?.(this.state);
    }
    for (const effect of transition.effects) {
      this.runEffect(effect);
    }
  }
}

/**
 * Multi-tab coordinator for the co-located engine Dedicated Worker.
 *
 * Uses a single exclusive Web Lock so exactly one tab spawns the Dedicated
 * Worker and holds OPFS SyncAccessHandles (`status: "leader"`). Sibling tabs
 * (`status: "follower"`) forward coarse commands over `BroadcastChannel` and
 * receive pushed `(revision, snapshot)` updates, promoting automatically via
 * Web Locks if the leader closes or crashes — with zero `TransactionLease`.
 */
export function createCoLocatedEngineCoordinator(
  options: CreateCoLocatedEngineCoordinatorOptions,
): CoLocatedEngineCoordinator {
  return new CoLocatedEngineCoordinatorImpl(options);
}
