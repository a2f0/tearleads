import type { EngineClient } from "@tearleads/client-sdk";

export type EngineProviderState =
  | { readonly status: "idle" }
  | { readonly requestId: number; readonly status: "opening" }
  | {
      readonly client: EngineClient;
      readonly requestId: number;
      readonly status: "ready";
    }
  | {
      readonly error: string;
      readonly requestId: number;
      readonly status: "error";
    };

export type EngineProviderEvent =
  | { readonly requestId: number; readonly type: "OPEN_STARTED" }
  | {
      readonly client: EngineClient;
      readonly requestId: number;
      readonly type: "OPEN_SUCCEEDED";
    }
  | {
      readonly error: string;
      readonly requestId: number;
      readonly type: "OPEN_FAILED";
    }
  | { readonly type: "CLOSED" };

export interface EngineProviderTransition {
  readonly closeClients: ReadonlyArray<EngineClient>;
  readonly state: EngineProviderState;
}

export const INITIAL_ENGINE_PROVIDER_STATE: EngineProviderState = {
  status: "idle",
};

/**
 * Pure transition function for {@link EngineProvider}. Tags every async open
 * attempt with a monotonic `requestId` so superseded opens return their stale
 * `EngineClient` in `closeClients` instead of overwriting newer state.
 */
export function transitionEngineProviderState(
  state: EngineProviderState,
  event: EngineProviderEvent,
): EngineProviderTransition {
  switch (event.type) {
    case "OPEN_STARTED":
      return {
        closeClients: state.status === "ready" ? [state.client] : [],
        state: { requestId: event.requestId, status: "opening" },
      };
    case "OPEN_SUCCEEDED":
      if (state.status !== "opening" || state.requestId !== event.requestId) {
        return { closeClients: [event.client], state };
      }
      return {
        closeClients: [],
        state: {
          client: event.client,
          requestId: event.requestId,
          status: "ready",
        },
      };
    case "OPEN_FAILED":
      if (state.status !== "opening" || state.requestId !== event.requestId) {
        return { closeClients: [], state };
      }
      return {
        closeClients: [],
        state: {
          error: event.error,
          requestId: event.requestId,
          status: "error",
        },
      };
    case "CLOSED":
      return {
        closeClients: state.status === "ready" ? [state.client] : [],
        state: INITIAL_ENGINE_PROVIDER_STATE,
      };
  }
}
