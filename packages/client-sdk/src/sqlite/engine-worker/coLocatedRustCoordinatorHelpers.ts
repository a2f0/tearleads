import {
  type CoLocatedRustLeaderRef,
  type CreateCoLocatedRustEngineCoordinatorOptions,
  computeRustRetryDelayMs,
  hasRustLeaderChanged,
} from "./coLocatedRustCoordinatorTypes";
import type { OtherEngineLeader } from "./coLocatedRustCrossTabMessages";
import type { CoLocatedRustEngineResultPayload } from "./coLocatedRustEngineProtocol";
import type { CoLocatedRustEngineCommand } from "./coLocatedRustWorkerClient";
import { EngineLostError } from "./engineLostError";
import type {
  EngineWorkerLeaderEffect,
  EngineWorkerLeaderEvent,
  EngineWorkerLeaderState,
} from "./engineWorkerLeaderMachine";

interface QueuedCommand {
  readonly command: CoLocatedRustEngineCommand;
  readonly resolve: (payload: CoLocatedRustEngineResultPayload) => void;
  readonly reject: (error: Error) => void;
  /** Unset while the queue is held. */
  timeoutId?: ReturnType<typeof setTimeout> | undefined;
}

const SESSION_METHODS: ReadonlySet<string> = new Set([
  "openDocumentSession",
  "applyDocumentSessionEdit",
  "closeDocumentSession",
]);

/** Queues commands issued while leader election or failover is in progress. */
export class CoLocatedRustCommandQueue {
  private readonly queued: QueuedCommand[] = [];
  private held = false;

  constructor(private readonly timeoutMs: number) {}

  enqueue(
    command: CoLocatedRustEngineCommand,
  ): Promise<CoLocatedRustEngineResultPayload> {
    return new Promise<CoLocatedRustEngineResultPayload>((resolve, reject) => {
      const entry: QueuedCommand = { command, reject, resolve };
      this.queued.push(entry);
      if (!this.held) this.startTimeout(entry);
    });
  }

  /**
   * While held, queued commands wait without a time limit. Only the user can end
   * the wait for a tab with another engine, and the commands can be edits.
   */
  setHeld(held: boolean): void {
    if (this.held === held) return;
    this.held = held;
    for (const entry of this.queued) {
      clearTimeout(entry.timeoutId);
      if (!held) this.startTimeout(entry);
    }
  }

  private startTimeout(entry: QueuedCommand): void {
    entry.timeoutId = setTimeout(() => {
      const idx = this.queued.indexOf(entry);
      if (idx >= 0) {
        this.queued.splice(idx, 1);
      }
      entry.reject(
        new EngineLostError(
          `Timed out waiting for Rust engine leader while queuing "${entry.command.method}".`,
        ),
      );
    }, this.timeoutMs);
  }

  flush(
    dispatch: (
      command: CoLocatedRustEngineCommand,
    ) => Promise<CoLocatedRustEngineResultPayload>,
  ): void {
    const items = this.queued.splice(0, this.queued.length);
    for (const item of items) {
      clearTimeout(item.timeoutId);
      void dispatch(item.command).then(item.resolve, item.reject);
    }
  }

  /** Refuses what was asked about open documents. Their views open them again. */
  failSessionCommands(): void {
    this.fail("The engine was replaced.", ({ command }) =>
      SESSION_METHODS.has(command.method),
    );
  }

  failAll(reason: string): void {
    this.fail(reason, () => true);
  }

  private fail(
    reason: string,
    matches: (item: QueuedCommand) => boolean,
  ): void {
    for (const item of this.queued.filter(matches)) {
      this.queued.splice(this.queued.indexOf(item), 1);
      clearTimeout(item.timeoutId);
      item.reject(new EngineLostError(reason));
    }
  }
}

/** What a coordinator without an engine answers, for now or for good. */
export function coordinatorFailed({
  reason,
  retryAttempt,
}: Extract<EngineWorkerLeaderState, { readonly status: "failed" }>): Error {
  const message = `Co-located Rust engine coordinator failed: ${reason}`;
  // Without another attempt no engine will come, so nobody must wait for one.
  return retryAttempt > 0 ? new EngineLostError(message) : new Error(message);
}

/** A leader that opened the database for someone else ends this tab's start. */
export function leaderScopeConflict(
  { openOptions }: CreateCoLocatedRustEngineCoordinatorOptions,
  leaderScopeKey: string,
): EngineWorkerLeaderEvent | null {
  return leaderScopeKey === openOptions.scopeKey
    ? null
    : {
        reason: `Database "${openOptions.dbName}" is already open under a different scopeKey.`,
        type: "SCOPE_CONFLICT",
      };
}

export function otherEngineAnnounced(
  options: CreateCoLocatedRustEngineCoordinatorOptions,
  { epoch, scopeKey }: OtherEngineLeader,
): EngineWorkerLeaderEvent {
  return (
    leaderScopeConflict(options, scopeKey) ?? {
      leaderEpoch: epoch,
      type: "OTHER_ENGINE_ANNOUNCED",
    }
  );
}

interface RoleWaiter {
  readonly reject: (error: Error) => void;
  readonly resolve: () => void;
  readonly timeoutId: ReturnType<typeof setTimeout>;
}

function hasResolvedDeleteRole(state: EngineWorkerLeaderState): boolean {
  return (
    state.status === "leader" ||
    (state.status === "follower" && state.leaderId !== null) ||
    state.status === "other-engine" ||
    state.status === "failed" ||
    state.status === "closing" ||
    state.status === "closed"
  );
}

/** Tracks callers waiting for election or failover to settle before deleting. */
export class CoLocatedRustRoleWaiters {
  private readonly waiters: RoleWaiter[] = [];

  constructor(private readonly timeoutMs: number) {}

  waitUntilSettled(getState: () => EngineWorkerLeaderState): Promise<void> {
    if (hasResolvedDeleteRole(getState())) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const entry: RoleWaiter = {
        reject,
        resolve,
        timeoutId: setTimeout(() => {
          const idx = this.waiters.indexOf(entry);
          if (idx >= 0) {
            this.waiters.splice(idx, 1);
          }
          reject(
            new Error(
              `Timed out waiting for Rust engine leader while deleting database after ${this.timeoutMs}ms.`,
            ),
          );
        }, this.timeoutMs),
      };
      this.waiters.push(entry);
    });
  }

  notify(state: EngineWorkerLeaderState): void {
    if (!hasResolvedDeleteRole(state) || this.waiters.length === 0) {
      return;
    }
    const ready = this.waiters.splice(0, this.waiters.length);
    for (const waiter of ready) {
      clearTimeout(waiter.timeoutId);
      waiter.resolve();
    }
  }

  failAll(reason: string): void {
    const pending = this.waiters.splice(0, this.waiters.length);
    for (const waiter of pending) {
      clearTimeout(waiter.timeoutId);
      waiter.reject(new Error(reason));
    }
  }
}

export interface CoordinatorDeleteDriver {
  readonly close: () => Promise<void>;
  readonly deleteAsLeader: () => Promise<void>;
  readonly forwardDelete: (
    scopeKey: string,
    epoch: number,
  ) => Promise<CoLocatedRustEngineResultPayload>;
  readonly getState: () => EngineWorkerLeaderState;
  readonly hasWorker: () => boolean;
  readonly roleWaiters: CoLocatedRustRoleWaiters;
  readonly scopeKey: string;
  readonly start: () => void;
}

/**
 * Executes `deleteDatabase()` from either the leader tab or a follower tab.
 * Followers wait for leader discovery if electing, forward the scope- and
 * epoch-bound delete request over BroadcastChannel, and close themselves once
 * the leader confirms deletion so they do not re-elect and recreate the vault.
 */
export async function runCoordinatorDeleteDatabase(
  driver: CoordinatorDeleteDriver,
): Promise<void> {
  const initial = driver.getState();
  if (initial.status === "closed" || initial.status === "closing") {
    throw new Error("Co-located Rust engine coordinator is closed.");
  }
  if (initial.status === "failed") {
    throw coordinatorFailed(initial);
  }
  if (initial.status === "idle") {
    driver.start();
  }
  await driver.roleWaiters.waitUntilSettled(driver.getState);
  const current = driver.getState();
  if (current.status === "closed" || current.status === "closing") {
    throw new Error("Co-located Rust engine coordinator is closed.");
  }
  if (current.status === "failed") {
    throw coordinatorFailed(current);
  }
  if (current.status === "other-engine") {
    throw new Error("Another tab uses the database with a different version.");
  }
  if (current.status === "leader") {
    if (!driver.hasWorker()) {
      throw new Error("Co-located Rust engine worker is not active.");
    }
    await driver.deleteAsLeader();
    return;
  }
  if (current.status === "follower" && current.leaderId !== null) {
    const payload = await driver.forwardDelete(
      driver.scopeKey,
      current.leaderEpoch,
    );
    if (payload.kind !== "deleted") {
      throw new Error(
        `Unexpected response kind "${payload.kind}" while deleting Rust engine database.`,
      );
    }
    await driver.close();
    return;
  }
  throw new Error(
    "Co-located Rust engine coordinator could not resolve leader for deleteDatabase().",
  );
}

export interface LeaderDeleteReplyTarget {
  readonly requestId: string;
  readonly senderId: string;
}

export interface LeaderDeleteDriver {
  readonly clearSecrets: () => void;
  readonly close: () => Promise<void>;
  readonly deleteWorkerDatabase: () => Promise<void>;
  readonly describeError: (error: unknown) => string;
  readonly expectedScopeKey: string;
  readonly getLeaderEpoch: () => number | null;
  readonly hasWorker: () => boolean;
  readonly onDatabaseDeletedLocal: (epoch: number) => void;
  readonly postDatabaseDeleted: (epoch: number) => void;
  readonly postReply: (
    requestId: string,
    targetId: string,
    result:
      | {
          readonly ok: true;
          readonly payload: CoLocatedRustEngineResultPayload;
        }
      | { readonly ok: false; readonly error: string },
  ) => void;
}

/**
 * Serializes leader-side `deleteDatabase()` executions and fans out replies to
 * all concurrent follower delete requests before broadcasting `database-deleted`
 * and closing the coordinator channel.
 */
export class CoLocatedRustLeaderDeleteController {
  private activeDelete: Promise<void> | null = null;
  private readonly replyTargets: LeaderDeleteReplyTarget[] = [];

  constructor(private readonly driver: LeaderDeleteDriver) {}

  run(replyTarget?: LeaderDeleteReplyTarget): Promise<void> {
    if (replyTarget) {
      this.replyTargets.push(replyTarget);
    }
    this.activeDelete ??= this.performDelete();
    return this.activeDelete;
  }

  handleForwardedRequest(request: {
    readonly epoch: number;
    readonly requestId: string;
    readonly scopeKey: string;
    readonly senderId: string;
  }): void {
    const activeEpoch = this.driver.getLeaderEpoch();
    if (activeEpoch === null) return;
    if (
      !this.driver.hasWorker() ||
      request.scopeKey !== this.driver.expectedScopeKey ||
      request.epoch !== activeEpoch
    ) {
      this.driver.postReply(request.requestId, request.senderId, {
        error: "Delete request scopeKey or epoch does not match active leader.",
        ok: false,
      });
      return;
    }
    void this.run({
      requestId: request.requestId,
      senderId: request.senderId,
    }).catch(() => {
      // Reply was posted by performDelete; suppress unhandled rejection.
    });
  }

  private flushReplies(
    result:
      | {
          readonly ok: true;
          readonly payload: CoLocatedRustEngineResultPayload;
        }
      | { readonly ok: false; readonly error: string },
  ): void {
    const targets = this.replyTargets.splice(0, this.replyTargets.length);
    for (const target of targets) {
      this.driver.postReply(target.requestId, target.senderId, result);
    }
  }

  private async performDelete(): Promise<void> {
    const deleteEpoch = this.driver.getLeaderEpoch();
    if (deleteEpoch === null) {
      const error = new Error(
        "Co-located Rust engine coordinator is not leader.",
      );
      this.activeDelete = null;
      this.flushReplies({ error: error.message, ok: false });
      throw error;
    }
    try {
      await this.driver.deleteWorkerDatabase();
    } catch (error) {
      this.activeDelete = null;
      this.flushReplies({
        error: this.driver.describeError(error),
        ok: false,
      });
      throw error;
    }
    this.driver.clearSecrets();
    this.driver.onDatabaseDeletedLocal(deleteEpoch);
    this.flushReplies({ ok: true, payload: { kind: "deleted" } });
    this.driver.postDatabaseDeleted(deleteEpoch);
    await this.driver.close();
  }
}

/**
 * How long an engine has to run, in base retry delays, before its next crash
 * counts as the first one again: 10 seconds by default.
 */
const SETTLED_AFTER_BASE_DELAYS = 40;

/** Manages exponential backoff retry scheduling for coordinator recovery. */
export class CoLocatedRustRetryScheduler {
  private timerId: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly baseDelayMs: number) {}

  schedule(attempt: number, onFire: () => void): void {
    this.start(computeRustRetryDelayMs(this.baseDelayMs, attempt), onFire);
  }

  /** Runs `onSettled` unless the engine that has just opened fails before. */
  scheduleSettled(onSettled: () => void): void {
    this.start(this.baseDelayMs * SETTLED_AFTER_BASE_DELAYS, onSettled);
  }

  private start(delayMs: number, onFire: () => void): void {
    this.cancel();
    this.timerId = setTimeout(() => {
      this.timerId = null;
      onFire();
    }, delayMs);
  }

  cancel(): void {
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
  }
}

/** Updates leader tracking and invokes `onLeaderChange` without throwing. */
export function recordAndEmitLeaderChange(
  previous: CoLocatedRustLeaderRef | null,
  next: CoLocatedRustLeaderRef & { readonly role: "leader" | "follower" },
  onLeaderChange: CreateCoLocatedRustEngineCoordinatorOptions["onLeaderChange"],
  onEngineReplaced: () => void,
): CoLocatedRustLeaderRef {
  const { epoch, leaderId, role } = next;
  const isFailover = hasRustLeaderChanged(previous, leaderId, epoch);
  if (isFailover) onEngineReplaced();
  try {
    onLeaderChange?.({ epoch, isFailover, leaderId, role });
  } catch {
    // Host callbacks must not break coordinator state transitions.
  }
  return { epoch, leaderId };
}

export interface CoordinatorEffectDriver {
  readonly announceClosing: (epoch: number) => void;
  readonly cancelRetry: () => void;
  readonly failForwarded: (reason: string) => void;
  readonly failPending: (reason: string) => void;
  readonly pingLeader: () => void;
  readonly releaseLeaderLock: () => void;
  readonly requestLeaderLock: (epoch: number) => void;
  readonly scheduleRetry: (attempt: number, epoch: number) => void;
  readonly startWorker: (epoch: number) => void;
  readonly stopWorker: () => void;
}

/** Dispatches a single pure state-machine effect on the coordinator host. */
export function executeCoordinatorEffect(
  effect: EngineWorkerLeaderEffect,
  driver: CoordinatorEffectDriver,
): void {
  switch (effect.type) {
    case "REQUEST_LEADER_LOCK":
      driver.requestLeaderLock(effect.epoch);
      return;
    case "PING_LEADER":
      driver.pingLeader();
      return;
    case "START_WORKER":
      driver.startWorker(effect.epoch);
      return;
    case "STOP_WORKER":
      driver.stopWorker();
      return;
    case "ANNOUNCE_CLOSING":
      driver.announceClosing(effect.epoch);
      return;
    case "RELEASE_LEADER_LOCK":
      driver.releaseLeaderLock();
      return;
    case "SCHEDULE_RETRY":
      driver.scheduleRetry(effect.attempt, effect.epoch);
      return;
    case "CANCEL_RETRY":
      driver.cancelRetry();
      return;
    case "FAIL_FORWARDED_COMMANDS":
      driver.failForwarded(effect.reason);
      return;
    case "FAIL_PENDING_COMMANDS":
      driver.failPending(effect.reason);
  }
}
