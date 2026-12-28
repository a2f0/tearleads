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

export interface ElectrobunNativeSyncBridge {
  readonly close: () => Promise<void>;
  readonly epoch: number;
  readonly transport: NativeSyncTransportSource;
}

export interface SetupElectrobunNativeSyncOptions {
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

  const deliver = (events: readonly NativeSyncPushEvent[]) => {
    for (const item of events) {
      if (state.status === "closed") {
        return;
      }
      if (subscriber) {
        subscriber(item);
      } else if (buffered.length < MAX_BUFFERED_PUSH_EVENTS) {
        buffered.push(item);
      }
    }
  };

  const pollLoop = (async () => {
    while (state.status === "polling") {
      try {
        const rawBatch = await bridge.postJson(
          ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH,
          { epoch, timeoutMs: pollTimeoutMs },
          {
            headers: {
              [ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER]: connectionId,
            },
            signal: abortController.signal,
          },
        );
        if (state.status !== "polling") {
          break;
        }
        const batch = parseNativeSyncPushBatch(rawBatch);
        deliver(batch.events);
        if (batch.closed) {
          state = transitionElectrobunNativeSyncState(state, {
            type: "server-closed",
          }).state;
          break;
        }
      } catch {
        if (state.status !== "polling") {
          break;
        }
        await sleepAbortable(retryDelayMs, abortController.signal);
      }
    }
  })();

  const isClosed = (): boolean => state.status === "closed";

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
    epoch,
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
