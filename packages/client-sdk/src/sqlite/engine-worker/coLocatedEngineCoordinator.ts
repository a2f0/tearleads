import {
  type CoLocatedDedicatedWorker,
  CoLocatedWorkerClient,
} from "./coLocatedWorkerClient";
import {
  type EngineWorkerLeaderEffect,
  type EngineWorkerLeaderEvent,
  type EngineWorkerLeaderState,
  INITIAL_ENGINE_WORKER_LEADER_STATE,
  transitionEngineWorkerLeader,
} from "./engineWorkerLeaderMachine";
import {
  type CoLocatedBroadcastChannel,
  type CoLocatedCheckpointEntry,
  type CoLocatedCommandResult,
  type CoLocatedCrossTabMessage,
  type CoLocatedDomainCommand,
  type CoLocatedEngineOpenOptions,
  type CoLocatedLockManager,
  isCrossTabMessage,
  resolveDefaultChannel,
  resolveDefaultLocks,
} from "./protocol";

export type { CoLocatedDedicatedWorker } from "./coLocatedWorkerClient";
export type {
  CoLocatedBroadcastChannel,
  CoLocatedLockManager,
} from "./protocol";

const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;

export interface CreateCoLocatedEngineCoordinatorOptions {
  readonly openOptions: CoLocatedEngineOpenOptions;
  readonly createWorker: () => CoLocatedDedicatedWorker;
  readonly channelName?: string;
  readonly lockName?: string;
  readonly tabId?: string;
  readonly commandTimeoutMs?: number;
  readonly locks?: CoLocatedLockManager;
  readonly createBroadcastChannel?: (name: string) => CoLocatedBroadcastChannel;
  readonly onSnapshot?: (result: CoLocatedCommandResult) => void;
  readonly onStateChange?: (state: EngineWorkerLeaderState) => void;
}

export interface CoLocatedEngineCoordinator {
  readonly tabId: string;
  start(): void;
  getState(): EngineWorkerLeaderState;
  getLatestSnapshot(): CoLocatedCommandResult | null;
  ensureSchema(): Promise<CoLocatedCommandResult>;
  upsertCheckpoints(
    entries: ReadonlyArray<CoLocatedCheckpointEntry>,
  ): Promise<CoLocatedCommandResult>;
  querySnapshot(keyPrefix?: string): Promise<CoLocatedCommandResult>;
  deleteCheckpoint(key: string): Promise<CoLocatedCommandResult>;
  execute(command: CoLocatedDomainCommand): Promise<CoLocatedCommandResult>;
  deleteDatabase(): Promise<void>;
  close(): Promise<void>;
}

interface PendingFollowerCommand {
  readonly resolve: (result: CoLocatedCommandResult) => void;
  readonly reject: (error: Error) => void;
  readonly timeoutId: ReturnType<typeof setTimeout>;
}

interface QueuedCommand {
  readonly command: CoLocatedDomainCommand;
  readonly resolve: (result: CoLocatedCommandResult) => void;
  readonly reject: (error: Error) => void;
}

function describeError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

class CoLocatedEngineCoordinatorImpl implements CoLocatedEngineCoordinator {
  readonly tabId: string;
  private readonly channelName: string;
  private readonly lockName: string;
  private readonly commandTimeoutMs: number;
  private readonly locks: CoLocatedLockManager;
  private readonly createBroadcastChannel: (
    name: string,
  ) => CoLocatedBroadcastChannel;
  private readonly workerClient: CoLocatedWorkerClient;
  private readonly pendingFollower = new Map<string, PendingFollowerCommand>();
  private readonly queued: QueuedCommand[] = [];
  private readonly boundChannelListener: (event: Event) => void;

  private state: EngineWorkerLeaderState = INITIAL_ENGINE_WORKER_LEADER_STATE;
  private latestSnapshot: CoLocatedCommandResult | null = null;
  private channel: CoLocatedBroadcastChannel | null = null;
  private releaseLock: (() => void) | null = null;
  private nextCommandSeq = 1;

  constructor(
    private readonly options: CreateCoLocatedEngineCoordinatorOptions,
  ) {
    this.tabId = options.tabId ?? crypto.randomUUID();
    this.channelName =
      options.channelName ??
      `tearleads-co-located-engine:${options.openOptions.dbName}`;
    this.lockName =
      options.lockName ??
      `tearleads-co-located-engine-lock:${options.openOptions.dbName}`;
    this.commandTimeoutMs =
      options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.locks = options.locks ?? resolveDefaultLocks();
    this.createBroadcastChannel =
      options.createBroadcastChannel ?? resolveDefaultChannel;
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
    this.boundChannelListener = (event) => {
      this.handleChannelEvent(event);
    };
  }

  start(): void {
    if (this.state.status !== "idle") {
      return;
    }
    this.channel = this.createBroadcastChannel(this.channelName);
    this.channel.addEventListener("message", this.boundChannelListener);
    this.dispatchEvent({ type: "START" });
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
    if (this.state.status === "closed") {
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
      return this.forwardToLeader(command);
    }
    return new Promise((resolve, reject) => {
      this.queued.push({ command, reject, resolve });
    });
  }

  async deleteDatabase(): Promise<void> {
    if (this.state.status === "leader" && this.workerClient.hasWorker()) {
      await this.workerClient.deleteDatabase();
    }
    await this.close();
  }

  async close(): Promise<void> {
    if (this.state.status === "closed") {
      return;
    }
    if (this.state.status === "leader" && this.workerClient.hasWorker()) {
      await this.workerClient.stop(false);
    }
    this.dispatchEvent({ type: "CLOSE" });
    this.channel?.removeEventListener?.("message", this.boundChannelListener);
    this.channel?.close();
    this.channel = null;
  }

  private recordSnapshot(result: CoLocatedCommandResult): void {
    this.latestSnapshot = result;
    this.dispatchEvent({
      revision: result.revision,
      type: "SNAPSHOT_OBSERVED",
    });
    this.options.onSnapshot?.(result);
  }

  private async executeOnLeader(
    command: CoLocatedDomainCommand,
  ): Promise<CoLocatedCommandResult> {
    const result = await this.workerClient.runCommand(command);
    this.recordSnapshot(result);
    if (result.dirtySlices.length > 0 && this.state.status === "leader") {
      this.channel?.postMessage({
        epoch: this.state.epoch,
        leaderId: this.tabId,
        result,
        type: "snapshot",
      });
    }
    return result;
  }

  private forwardToLeader(
    command: CoLocatedDomainCommand,
  ): Promise<CoLocatedCommandResult> {
    const ch = this.channel;
    if (!ch) {
      return Promise.reject(
        new Error("Cross-tab broadcast channel is closed."),
      );
    }
    const requestId = `${this.tabId}:${this.nextCommandSeq++}`;
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.pendingFollower.delete(requestId);
        reject(
          new Error(
            `Forwarded command ${command.method} timed out awaiting leader reply.`,
          ),
        );
      }, this.commandTimeoutMs);
      this.pendingFollower.set(requestId, { reject, resolve, timeoutId });
      ch.postMessage({
        command,
        requestId,
        senderId: this.tabId,
        type: "command",
      });
    });
  }

  private flushQueued(): void {
    if (this.queued.length === 0) {
      return;
    }
    if (this.state.status === "leader" && this.workerClient.isReady()) {
      for (const item of this.queued.splice(0)) {
        this.executeOnLeader(item.command).then(item.resolve, item.reject);
      }
      return;
    }
    if (this.state.status === "follower" && this.state.leaderId !== null) {
      for (const item of this.queued.splice(0)) {
        this.forwardToLeader(item.command).then(item.resolve, item.reject);
      }
    }
  }

  private handleChannelEvent(event: Event): void {
    if (!(event instanceof MessageEvent) || !isCrossTabMessage(event.data)) {
      return;
    }
    const message = event.data;
    switch (message.type) {
      case "leader-ping":
        this.onLeaderPing();
        return;
      case "leader-ready":
        this.onLeaderReady(message.leaderId, message.latestRevision);
        return;
      case "leader-closing":
        if (
          this.state.status === "follower" &&
          this.state.leaderId === message.leaderId
        ) {
          this.dispatchEvent({ type: "LEADER_LOST" });
        }
        return;
      case "command":
        this.onForwardedCommand(
          message.requestId,
          message.senderId,
          message.command,
        );
        return;
      case "reply":
        this.onCommandReply(message);
        return;
      case "snapshot":
        if (message.leaderId !== this.tabId) {
          this.recordSnapshot(message.result);
        }
    }
  }

  private onLeaderPing(): void {
    if (this.state.status === "leader" && this.workerClient.isReady()) {
      this.channel?.postMessage({
        epoch: this.state.epoch,
        latestRevision: this.state.latestRevision,
        leaderId: this.tabId,
        type: "leader-ready",
      });
    }
  }

  private onLeaderReady(leaderId: string, latestRevision: number): void {
    if (leaderId === this.tabId) {
      return;
    }
    this.dispatchEvent({
      latestRevision,
      leaderId,
      type: "LEADER_ANNOUNCED",
    });
    this.flushQueued();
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
        this.channel?.postMessage({
          ok: true,
          requestId,
          result,
          targetId: senderId,
          type: "reply",
        });
      },
      (error: unknown) => {
        this.channel?.postMessage({
          error: describeError(error),
          ok: false,
          requestId,
          targetId: senderId,
          type: "reply",
        });
      },
    );
  }

  private onCommandReply(
    message: Extract<CoLocatedCrossTabMessage, { type: "reply" }>,
  ): void {
    if (message.targetId !== this.tabId) {
      return;
    }
    const pending = this.pendingFollower.get(message.requestId);
    if (!pending) {
      return;
    }
    this.pendingFollower.delete(message.requestId);
    clearTimeout(pending.timeoutId);
    if (message.ok) {
      this.recordSnapshot(message.result);
      pending.resolve(message.result);
    } else {
      pending.reject(new Error(message.error));
    }
  }

  private runEffect(effect: EngineWorkerLeaderEffect): void {
    switch (effect.type) {
      case "REQUEST_LEADER_LOCK":
        this.requestLeaderLock();
        return;
      case "PING_LEADER":
        this.channel?.postMessage({
          senderId: this.tabId,
          type: "leader-ping",
        });
        return;
      case "START_WORKER":
        this.startWorkerForEpoch(effect.epoch);
        return;
      case "STOP_WORKER":
        void this.workerClient.stop(true);
        return;
      case "ANNOUNCE_CLOSING":
        this.channel?.postMessage({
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
      case "FAIL_PENDING_COMMANDS":
        this.failPending(effect.reason);
    }
  }

  private requestLeaderLock(): void {
    void this.locks.request(this.lockName, async () => {
      if (this.state.status === "closed") {
        return;
      }
      await new Promise<void>((resolve) => {
        this.releaseLock = resolve;
        this.dispatchEvent({ type: "LOCK_ACQUIRED" });
      });
    });
  }

  private startWorkerForEpoch(epoch: number): void {
    this.workerClient.start((schemaResult) => {
      if (this.state.status !== "leader" || this.state.epoch !== epoch) {
        return;
      }
      this.recordSnapshot(schemaResult);
      this.channel?.postMessage({
        epoch,
        latestRevision: schemaResult.revision,
        leaderId: this.tabId,
        type: "leader-ready",
      });
      this.flushQueued();
    });
  }

  private failPending(reason: string): void {
    for (const [id, pending] of this.pendingFollower) {
      clearTimeout(pending.timeoutId);
      pending.reject(new Error(reason));
      this.pendingFollower.delete(id);
    }
    for (const item of this.queued.splice(0)) {
      item.reject(new Error(reason));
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
