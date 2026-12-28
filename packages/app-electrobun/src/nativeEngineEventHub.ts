const ACTIVE_POLL_INTERVAL_MS = 20;
const IDLE_POLL_INTERVAL_MS = 100;
const ACTIVE_WINDOW_MS = 2_000;

type PumpState =
  | { readonly status: "disabled" }
  | { readonly epoch: number; readonly status: "active" }
  | { readonly status: "closed" };

interface EventWaiter {
  readonly expectedEpoch: number;
  readonly resolve: (payloadJson: string) => void;
  readonly cleanup: () => void;
}

function closedEventsJson(epoch: number): string {
  return JSON.stringify({ closed: true, epoch, events: [] });
}

function emptyEventsJson(epoch: number): string {
  return JSON.stringify({ closed: false, epoch, events: [] });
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
 * least one long-poll request is parked. Never blocks Bun's HTTP server.
 */
export class NativeEngineEventPump {
  private readonly pollJson: (
    expectedEpoch: number,
    timeoutMs: number,
  ) => string;
  private readonly waiters = new Set<EventWaiter>();
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private state: PumpState = { status: "disabled" };
  private lastActivityMs = 0;

  constructor(pollJson: (expectedEpoch: number, timeoutMs: number) => string) {
    this.pollJson = pollJson;
  }

  get epoch(): number {
    return this.state.status === "active" ? this.state.epoch : 0;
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
        this.finishWaiter(waiter, closedEventsJson(waiter.expectedEpoch));
      }
    }
    if (this.state.status !== "active") {
      this.stopTimer();
    } else {
      this.flush();
    }
  }

  markActivity(): void {
    this.lastActivityMs = Date.now();
    this.flush();
  }

  close(): void {
    this.state = { status: "closed" };
    this.stopTimer();
    for (const waiter of [...this.waiters]) {
      this.finishWaiter(waiter, closedEventsJson(waiter.expectedEpoch));
    }
  }

  waitForEvents(
    expectedEpoch: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!this.isMatchingEpoch(expectedEpoch)) {
      return Promise.resolve(closedEventsJson(expectedEpoch));
    }
    const immediate = this.safePoll(expectedEpoch);
    if (classifyBatch(immediate) !== "empty" || timeoutMs <= 0) {
      this.lastActivityMs = Date.now();
      return Promise.resolve(immediate);
    }
    if (signal?.aborted) {
      return Promise.resolve(emptyEventsJson(expectedEpoch));
    }

    return new Promise<string>((resolve) => {
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      const onAbort = () => {
        this.finishWaiter(waiter, emptyEventsJson(expectedEpoch));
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
        const finalBatch = this.isMatchingEpoch(expectedEpoch)
          ? this.safePoll(expectedEpoch)
          : closedEventsJson(expectedEpoch);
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
        this.finishWaiter(waiter, closedEventsJson(waiter.expectedEpoch));
      }
    }
    const next = this.waiters.values().next().value;
    if (!next) {
      this.stopTimer();
      return;
    }
    const batch = this.safePoll(next.expectedEpoch);
    const kind = classifyBatch(batch);
    if (kind === "closed") {
      this.lastActivityMs = Date.now();
      const targetEpoch = next.expectedEpoch;
      this.finishWaiter(next, batch);
      for (const waiter of [...this.waiters]) {
        if (waiter.expectedEpoch === targetEpoch) {
          this.finishWaiter(waiter, closedEventsJson(targetEpoch));
        }
      }
    } else if (kind === "events") {
      this.lastActivityMs = Date.now();
      this.finishWaiter(next, batch);
    }
    if (this.waiters.size > 0) {
      this.scheduleTimer();
    } else {
      this.stopTimer();
    }
  }

  private isMatchingEpoch(expectedEpoch: number): boolean {
    return (
      this.state.status === "active" &&
      expectedEpoch > 0 &&
      this.state.epoch === expectedEpoch
    );
  }

  private safePoll(expectedEpoch: number): string {
    try {
      return this.pollJson(expectedEpoch, 0);
    } catch (error) {
      console.error(
        "electrobun: native sync pollEvents failed",
        error instanceof Error ? error.message : String(error),
      );
      return closedEventsJson(expectedEpoch);
    }
  }

  private finishWaiter(waiter: EventWaiter, payloadJson: string): void {
    if (!this.waiters.delete(waiter)) {
      return;
    }
    waiter.cleanup();
    if (this.waiters.size === 0) {
      this.stopTimer();
    }
    waiter.resolve(payloadJson);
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
}
