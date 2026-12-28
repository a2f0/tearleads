import {
  type NativeSyncPushEvent,
  type NativeSyncTransportSource,
  parseNativeSyncPushBatch,
} from "@tearleads/client-sdk";
import {
  ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER,
  ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH,
  ELECTROBUN_NATIVE_ENGINE_PATH,
} from "../nativeBridgeProtocol";
import {
  type ElectrobunNativeSyncState,
  INITIAL_ELECTROBUN_NATIVE_SYNC_STATE,
  transitionElectrobunNativeSyncState,
} from "./electrobunNativeSyncState";
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

const MAX_BUFFERED_PUSH_EVENTS = 1024;
const DEFAULT_POLL_TIMEOUT_MS = 15_000;
const DEFAULT_RETRY_DELAY_MS = 250;
const MAX_RETRY_DELAY_MS = 2_000;
const SYNC_ERROR_FAILURE_THRESHOLD = 3;

export interface ElectrobunNativeSyncBridge {
  readonly close: () => Promise<void>;
  readonly transport: NativeSyncTransportSource;
}

export interface SetupElectrobunNativeSyncOptions {
  readonly onUnexpectedClose?: (() => void) | undefined;
  readonly pollTimeoutMs?: number | undefined;
  readonly retryDelayMs?: number | undefined;
}

function parseEnableNativeSyncResponse(raw: unknown): number {
  if (typeof raw !== "object" || raw === null) {
    throw new Error(
      "Electrobun native engine returned malformed enableNativeSync payload.",
    );
  }
  const ok = Reflect.get(raw, "ok");
  if (ok !== true) {
    const message = Reflect.get(raw, "message");
    throw new Error(
      typeof message === "string" && message.length > 0
        ? message
        : "Failed to enable Electrobun native Rust sync driver.",
    );
  }
  const epoch = Reflect.get(raw, "epoch");
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 1) {
    throw new Error(
      "Electrobun native engine returned invalid native sync epoch.",
    );
  }
  return epoch;
}

function sleepAbortable(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || delayMs <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const STREAM_CLOSED_ERROR_MESSAGE =
  "Electrobun native Rust sync event stream closed unexpectedly.";

type PollStepOutcome = "continue" | "retry" | "server-closed" | "stop";

async function runNativeSyncPollStep(input: {
  readonly bridge: ElectrobunNativeBridgeClient;
  readonly connectionId: string;
  readonly deliver: (events: readonly NativeSyncPushEvent[]) => void;
  readonly epoch: number;
  readonly isPolling: () => boolean;
  readonly pollTimeoutMs: number;
  readonly signal: AbortSignal;
}): Promise<PollStepOutcome> {
  let rawBatch: unknown;
  try {
    rawBatch = await input.bridge.postJson(
      ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH,
      { epoch: input.epoch, timeoutMs: input.pollTimeoutMs },
      {
        headers: {
          [ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER]: input.connectionId,
        },
        signal: input.signal,
      },
    );
  } catch {
    return input.isPolling() ? "retry" : "stop";
  }
  if (!input.isPolling()) {
    return "stop";
  }
  const batch = parseNativeSyncPushBatch(rawBatch);
  if (batch.epoch !== input.epoch) {
    return "retry";
  }
  input.deliver(batch.events);
  if (batch.closed) {
    input.deliver([
      { message: STREAM_CLOSED_ERROR_MESSAGE, type: "syncError" },
    ]);
    return "server-closed";
  }
  return "continue";
}

const REPEATED_POLL_FAILURE_MESSAGE =
  "Electrobun native Rust sync event poll failed repeatedly.";

async function runNativeSyncPollLoop(input: {
  readonly bridge: ElectrobunNativeBridgeClient;
  readonly connectionId: string;
  readonly deliver: (events: readonly NativeSyncPushEvent[]) => void;
  readonly epoch: number;
  readonly isPolling: () => boolean;
  readonly onServerClosed: () => void;
  readonly onUnexpectedClose?: (() => void) | undefined;
  readonly pollTimeoutMs: number;
  readonly retryDelayMs: number;
  readonly signal: AbortSignal;
}): Promise<void> {
  let consecutiveFailures = 0;
  const maxRetryDelay = Math.max(input.retryDelayMs, MAX_RETRY_DELAY_MS);
  while (input.isPolling()) {
    const outcome = await runNativeSyncPollStep(input);
    if (outcome === "stop") {
      break;
    }
    if (outcome === "server-closed") {
      input.onServerClosed();
      input.onUnexpectedClose?.();
      break;
    }
    if (outcome === "retry") {
      consecutiveFailures += 1;
      if (consecutiveFailures === SYNC_ERROR_FAILURE_THRESHOLD) {
        input.deliver([
          { message: REPEATED_POLL_FAILURE_MESSAGE, type: "syncError" },
        ]);
      }
      const backoff = Math.min(
        maxRetryDelay,
        input.retryDelayMs * 2 ** (consecutiveFailures - 1),
      );
      await sleepAbortable(backoff, input.signal);
      continue;
    }
    consecutiveFailures = 0;
  }
}

/**
 * Enables the in-process Rust `NativeSyncDriver` on `connectionId` inside the
 * Electrobun Bun main process and pumps pushed sync events into a
 * {@link NativeSyncTransportSource} over `/__electrobun/native/engine/events`.
 */
export async function setupElectrobunNativeSync(
  bridge: ElectrobunNativeBridgeClient,
  connectionId: string,
  options?: SetupElectrobunNativeSyncOptions,
): Promise<ElectrobunNativeSyncBridge> {
  const pollTimeoutMs = options?.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
  const retryDelayMs = options?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  const rawEnable = await bridge.postJson(ELECTROBUN_NATIVE_ENGINE_PATH, {
    connectionId,
    method: "enableNativeSync",
    params: { enabled: true },
  });
  const epoch = parseEnableNativeSyncResponse(rawEnable);

  let state: ElectrobunNativeSyncState = INITIAL_ELECTROBUN_NATIVE_SYNC_STATE;
  let subscriber: ((event: NativeSyncPushEvent) => void) | null = null;
  const buffered: NativeSyncPushEvent[] = [];

  const abortController = new AbortController();
  const enabledTransition = transitionElectrobunNativeSyncState(state, {
    abortController,
    epoch,
    type: "enabled",
  });
  state = enabledTransition.state;
  enabledTransition.abortToCancel?.abort();

  const isClosed = (): boolean => state.status === "closed";
  const isPolling = (): boolean => state.status === "polling";

  const deliver = (events: readonly NativeSyncPushEvent[]) => {
    for (const item of events) {
      if (isClosed()) {
        return;
      }
      if (subscriber) {
        subscriber(item);
      } else if (buffered.length < MAX_BUFFERED_PUSH_EVENTS) {
        buffered.push(item);
      }
    }
  };

  const pollLoop = runNativeSyncPollLoop({
    bridge,
    connectionId,
    deliver,
    epoch,
    isPolling,
    onServerClosed: () => {
      state = transitionElectrobunNativeSyncState(state, {
        type: "server-closed",
      }).state;
    },
    onUnexpectedClose: options?.onUnexpectedClose,
    pollTimeoutMs,
    retryDelayMs,
    signal: abortController.signal,
  });

  return {
    async close() {
      const transition = transitionElectrobunNativeSyncState(state, {
        type: "close",
      });
      state = transition.state;
      subscriber = null;
      buffered.length = 0;
      transition.abortToCancel?.abort();
      await pollLoop.catch(() => undefined);
    },
    transport: {
      subscribe(listener) {
        if (isClosed()) {
          return () => undefined;
        }
        subscriber = listener;
        if (buffered.length > 0) {
          const pending = buffered.splice(0, buffered.length);
          for (const item of pending) {
            if (subscriber === listener && !isClosed()) {
              listener(item);
            }
          }
        }
        return () => {
          if (subscriber === listener) {
            subscriber = null;
          }
        };
      },
    },
  };
}
