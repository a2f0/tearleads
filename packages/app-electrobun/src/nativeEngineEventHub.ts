const ACTIVE_POLL_INTERVAL_MS = 20;
const IDLE_POLL_INTERVAL_MS = 100;
const ACTIVE_WINDOW_MS = 2_000;
const DEFAULT_NATIVE_SYNC_LEASE_GRACE_MS = 10_000;

type PumpState =
  | { readonly status: "disabled" }
  | { readonly epoch: number; readonly status: "active" }
  | { readonly status: "closed" };

export type NativeEngineEventsPollResult =
  | { readonly ok: true; readonly payloadJson: string }
  | { readonly message: string; readonly ok: false };

interface EventWaiter {
  readonly expectedEpoch: number;
  readonly resolve: (result: NativeEngineEventsPollResult) => void;
  readonly cleanup: () => void;
}

export interface NativeEngineEventPumpOptions {
  readonly leaseGraceMs?: number | undefined;
  readonly onEpochClosed?: (() => void) | undefined;
  readonly onLeaseExpired?: ((generation: number) => void) | undefined;
}

function closedEventsResult(epoch: number): NativeEngineEventsPollResult {
  return {
    ok: true,
    payloadJson: JSON.stringify({ closed: true, epoch, events: [] }),
  };
}

function emptyEventsResult(epoch: number): NativeEngineEventsPollResult {
  return {
    ok: true,
    payloadJson: JSON.stringify({ closed: false, epoch, events: [] }),
  };
}

function classifyBatch(payloadJson: string): "closed" | "events" | "empty" {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (typeof parsed !== "object" || parsed === null) {
      return "closed";
    }
    if (Reflect.get(parsed, "closed") === true) {
      return "closed";
    }
    const events = Reflect.get(parsed, "events");
    return Array.isArray(events) && events.length > 0 ? "events" : "empty";
  } catch {
    return "closed";
  }
}

/**
 * Non-blocking push-event waiter hub for one open native Rust engine handle on
 * Bun's single-threaded event loop.
 *
 * Calls `pollEventsJson(epoch, 0)` (zero-blocking FFI drain) immediately on
 * incoming long-poll requests, immediately after every `callRawProto`, and on
 * a lightweight adaptive timer (`20ms` active / `100ms` idle) only while at
 * least one long-poll request is parked. When native sync is active with no
 * connected poller for `leaseGraceMs`, invokes `onLeaseExpired` so an orphaned
 * driver (for example after a renderer crash or reload onto a PIN lock screen)
 * is closed promptly.
 */
export class NativeEngineEventPump {
  private readonly pollJson: (
    expectedEpoch: number,
    timeoutMs: number,
  ) => string;
  private readonly leaseGraceMs: number;
  private readonly onEpochClosed: (() => void) | undefined;
  private readonly onLeaseExpired: ((generation: number) => void) | undefined;
  private readonly waiters = new Set<EventWaiter>();
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private leaseTimer: ReturnType<typeof setTimeout> | null = null;
  private leaseGeneration = 0;
  private state: PumpState = { status: "disabled" };
  private lastActivityMs = 0;

  constructor(
    pollJson: (expectedEpoch: number, timeoutMs: number) => string,
    options?: NativeEngineEventPumpOptions,
  ) {
    this.pollJson = pollJson;
    const grace = options?.leaseGraceMs;
    this.leaseGraceMs =
      typeof grace === "number" && Number.isFinite(grace) && grace > 0
        ? grace
        : DEFAULT_NATIVE_SYNC_LEASE_GRACE_MS;
    this.onEpochClosed = options?.onEpochClosed;
    this.onLeaseExpired = options?.onLeaseExpired;
  }

  setEpoch(nextEpoch: number): void {
    if (this.state.status === "closed") {
      return;
    }
    this.state =
      nextEpoch > 0
        ? { epoch: nextEpoch, status: "active" }
        : { status: "disabled" };
    this.lastActivityMs = Date.now();
    for (const waiter of [...this.waiters]) {
      if (!this.isMatchingEpoch(waiter.expectedEpoch)) {
        this.finishWaiter(waiter, closedEventsResult(waiter.expectedEpoch));
      }
    }
    if (this.state.status !== "active") {
      this.stopTimer();
      this.stopLeaseTimer();
    } else {
      this.flush();
      this.syncLeaseTimer();
    }
  }

  markActivity(): void {
    this.lastActivityMs = Date.now();
    this.flush();
    if (this.state.status === "active" && this.waiters.size === 0) {
      this.syncLeaseTimer();
    } else {
      this.stopLeaseTimer();
    }
  }

  isLeaseExpired(generation: number): boolean {
    return (
      this.state.status === "active" &&
      this.waiters.size === 0 &&
      this.leaseGeneration === generation
    );
  }

  close(): void {
    this.state = { status: "closed" };
    this.stopTimer();
    this.stopLeaseTimer();
    for (const waiter of [...this.waiters]) {
      this.finishWaiter(waiter, closedEventsResult(waiter.expectedEpoch));
    }
  }

  waitForEvents(
    expectedEpoch: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<NativeEngineEventsPollResult> {
    if (!this.isMatchingEpoch(expectedEpoch)) {
      return Promise.resolve(closedEventsResult(expectedEpoch));
    }
    this.stopLeaseTimer();
    const immediate = this.tryPoll(expectedEpoch);
    if (!immediate.ok) {
      this.syncLeaseTimer();
      return Promise.resolve(immediate);
    }
    const immediateKind = classifyBatch(immediate.payloadJson);
    if (immediateKind !== "empty" || timeoutMs <= 0) {
      this.lastActivityMs = Date.now();
      if (immediateKind === "closed") {
        this.completeClosedEpoch(expectedEpoch);
      } else {
        this.syncLeaseTimer();
      }
      return Promise.resolve(immediate);
    }
    if (signal?.aborted) {
      this.syncLeaseTimer();
      return Promise.resolve(emptyEventsResult(expectedEpoch));
    }

    return new Promise<NativeEngineEventsPollResult>((resolve) => {
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      const onAbort = () => {
        this.finishWaiter(waiter, emptyEventsResult(expectedEpoch));
      };
      const waiter: EventWaiter = {
        cleanup: () => {
          if (timeoutHandle !== null) {
            clearTimeout(timeoutHandle);
            timeoutHandle = null;
          }
          signal?.removeEventListener("abort", onAbort);
        },
        expectedEpoch,
        resolve,
      };
      timeoutHandle = setTimeout(() => {
        timeoutHandle = null;
        if (!this.waiters.has(waiter)) {
          return;
        }
        if (!this.isMatchingEpoch(expectedEpoch)) {
          this.finishWaiter(waiter, closedEventsResult(expectedEpoch));
          return;
        }
        const finalBatch = this.tryPoll(expectedEpoch);
        if (
          finalBatch.ok &&
          classifyBatch(finalBatch.payloadJson) === "closed"
        ) {
          this.completeClosedEpoch(expectedEpoch, waiter, finalBatch);
          return;
        }
        this.finishWaiter(waiter, finalBatch);
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.add(waiter);
      this.scheduleTimer();
    });
  }

  flush(): void {
    if (this.state.status !== "active" || this.waiters.size === 0) {
      this.stopTimer();
      return;
    }
    for (const waiter of [...this.waiters]) {
      if (!this.isMatchingEpoch(waiter.expectedEpoch)) {
        this.finishWaiter(waiter, closedEventsResult(waiter.expectedEpoch));
      }
    }
    const next = this.waiters.values().next().value;
    if (!next) {
      this.stopTimer();
      return;
    }
    const polled = this.tryPoll(next.expectedEpoch);
    if (!polled.ok) {
      this.finishWaiter(next, polled);
    } else {
      this.deliverPolledBatch(next, polled);
    }
    if (this.waiters.size > 0) {
      this.scheduleTimer();
    } else {
      this.stopTimer();
    }
  }

  private deliverPolledBatch(
    waiter: EventWaiter,
    polled: Extract<NativeEngineEventsPollResult, { readonly ok: true }>,
  ): void {
    const kind = classifyBatch(polled.payloadJson);
    if (kind === "closed") {
      this.completeClosedEpoch(waiter.expectedEpoch, waiter, polled);
    } else if (kind === "events") {
      this.lastActivityMs = Date.now();
      this.finishWaiter(waiter, polled);
    }
  }

  private completeClosedEpoch(
    targetEpoch: number,
    initialWaiter?: EventWaiter,
    initialResult?: NativeEngineEventsPollResult,
  ): void {
    this.lastActivityMs = Date.now();
    this.state = { status: "disabled" };
    this.stopTimer();
    this.stopLeaseTimer();
    if (initialWaiter && initialResult) {
      this.finishWaiter(initialWaiter, initialResult);
    }
    for (const other of [...this.waiters]) {
      if (other.expectedEpoch === targetEpoch) {
        this.finishWaiter(other, closedEventsResult(targetEpoch));
      }
    }
    this.onEpochClosed?.();
  }

  private isMatchingEpoch(expectedEpoch: number): boolean {
    return (
      this.state.status === "active" &&
      expectedEpoch > 0 &&
      this.state.epoch === expectedEpoch
    );
  }

  private tryPoll(expectedEpoch: number): NativeEngineEventsPollResult {
    try {
      return { ok: true, payloadJson: this.pollJson(expectedEpoch, 0) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("electrobun: native sync pollEvents failed", message);
      return { message, ok: false };
    }
  }

  private finishWaiter(
    waiter: EventWaiter,
    result: NativeEngineEventsPollResult,
  ): void {
    if (!this.waiters.delete(waiter)) {
      return;
    }
    waiter.cleanup();
    if (this.waiters.size === 0) {
      this.stopTimer();
      this.syncLeaseTimer();
    }
    waiter.resolve(result);
  }

  private scheduleTimer(): void {
    if (
      this.pollTimer !== null ||
      this.state.status !== "active" ||
      this.waiters.size === 0
    ) {
      return;
    }
    const delay =
      Date.now() - this.lastActivityMs < ACTIVE_WINDOW_MS
        ? ACTIVE_POLL_INTERVAL_MS
        : IDLE_POLL_INTERVAL_MS;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      this.flush();
    }, delay);
  }

  private stopTimer(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private syncLeaseTimer(): void {
    if (
      !this.onLeaseExpired ||
      this.state.status !== "active" ||
      this.waiters.size > 0
    ) {
      this.stopLeaseTimer();
      return;
    }
    this.stopLeaseTimer();
    const generation = this.leaseGeneration;
    this.leaseTimer = setTimeout(() => {
      this.leaseTimer = null;
      if (this.isLeaseExpired(generation)) {
        this.onLeaseExpired?.(generation);
      }
    }, this.leaseGraceMs);
  }

  private stopLeaseTimer(): void {
    this.leaseGeneration += 1;
    if (this.leaseTimer !== null) {
      clearTimeout(this.leaseTimer);
      this.leaseTimer = null;
    }
  }
}
