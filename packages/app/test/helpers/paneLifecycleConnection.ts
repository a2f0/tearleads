import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import type { EngineWasmRealtimeState } from "@tearleads/core/engine-wasm";

export interface EngineLifecycleTracker {
  ackCount: number;
  lastState: EngineWasmRealtimeState | null;
  unsubscribe: () => void;
}

const engineLifecycleTrackers = new WeakMap<
  EngineClient,
  EngineLifecycleTracker
>();

export function trackEngineLifecycle(
  client: EngineClient | null | undefined,
): EngineLifecycleTracker | null {
  if (!client) return null;
  const existing = engineLifecycleTrackers.get(client);
  if (existing) return existing;
  const tracker: EngineLifecycleTracker = {
    ackCount: 0,
    lastState: null,
    unsubscribe: () => {},
  };
  tracker.unsubscribe = client.onSyncStatus((status) => {
    const next = status.realtimeState;
    if (next === "acknowledged" && tracker.lastState !== "acknowledged") {
      tracker.ackCount += 1;
    }
    tracker.lastState = next;
  });
  engineLifecycleTrackers.set(client, tracker);
  return tracker;
}

export type EngineClientRef =
  | EngineClient
  | (() => EngineClient | null)
  | null
  | undefined;

export function resolveEngineClient(ref: EngineClientRef): EngineClient | null {
  return typeof ref === "function" ? ref() : (ref ?? null);
}

export function getLifecycleConnectionGeneration(
  sdk: Tearleads,
  engineClient?: EngineClientRef,
): number {
  const client = resolveEngineClient(engineClient);
  if (client) {
    return trackEngineLifecycle(client)?.ackCount ?? 0;
  }
  if (typeof engineClient === "function") {
    return 0;
  }
  return sdk.events.connectionGeneration;
}

export async function isLifecycleConnected(
  sdk: Tearleads,
  engineClient?: EngineClientRef,
): Promise<boolean> {
  const client = resolveEngineClient(engineClient);
  if (client) {
    trackEngineLifecycle(client);
    try {
      const res = await client.dispatch({ method: "syncStatus" });
      if (res.kind !== "syncStatus") return false;
      const tracker = trackEngineLifecycle(client);
      if (
        tracker &&
        res.status.realtimeState === "acknowledged" &&
        tracker.lastState !== "acknowledged"
      ) {
        tracker.ackCount += 1;
        tracker.lastState = "acknowledged";
      } else if (tracker) {
        tracker.lastState = res.status.realtimeState;
      }
      return res.status.realtimeState === "acknowledged";
    } catch {
      return false;
    }
  }
  if (typeof engineClient === "function") {
    return false;
  }
  return sdk.events.connected;
}
