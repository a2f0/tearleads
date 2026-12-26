export type EngineOpenIdentityState =
  | { readonly status: "closed" }
  | { readonly status: "unknown" }
  | {
      readonly fingerprint: string;
      readonly requestId: number;
      readonly status: "opening";
    }
  | {
      readonly fingerprint: string;
      readonly status: "open";
    }
  | {
      readonly requestId: number;
      readonly status: "closing";
    };

export type EngineOpenIdentityEvent =
  | {
      readonly fingerprint: string;
      readonly requestId: number;
      readonly type: "startOpen";
    }
  | {
      readonly fingerprint: string;
      readonly requestId: number;
      readonly type: "openSucceeded";
    }
  | {
      readonly requestId: number;
      readonly type: "openFailed";
    }
  | {
      readonly requestId: number;
      readonly type: "startClose";
    }
  | {
      readonly requestId: number;
      readonly type: "closeSucceeded";
    }
  | {
      readonly requestId: number;
      readonly type: "closeFailed";
    }
  | { readonly type: "invalidate" }
  | { readonly type: "engineRestarted" };

export const INITIAL_ENGINE_OPEN_IDENTITY_STATE: EngineOpenIdentityState = {
  status: "closed",
};

const UNKNOWN_ENGINE_OPEN_IDENTITY_STATE: EngineOpenIdentityState = {
  status: "unknown",
};

export function transitionEngineOpenIdentityState(
  state: EngineOpenIdentityState,
  event: EngineOpenIdentityEvent,
): EngineOpenIdentityState {
  switch (event.type) {
    case "engineRestarted":
      return INITIAL_ENGINE_OPEN_IDENTITY_STATE;
    case "startOpen":
      return {
        fingerprint: event.fingerprint,
        requestId: event.requestId,
        status: "opening",
      };
    case "openSucceeded":
      if (
        state.status === "opening" &&
        state.requestId === event.requestId &&
        state.fingerprint === event.fingerprint
      ) {
        return {
          fingerprint: event.fingerprint,
          status: "open",
        };
      }
      return state;
    case "openFailed":
      if (state.status === "opening" && state.requestId === event.requestId) {
        return UNKNOWN_ENGINE_OPEN_IDENTITY_STATE;
      }
      return state;
    case "startClose":
      return {
        requestId: event.requestId,
        status: "closing",
      };
    case "closeSucceeded":
      if (state.status === "closing" && state.requestId === event.requestId) {
        return INITIAL_ENGINE_OPEN_IDENTITY_STATE;
      }
      return state;
    case "closeFailed":
      if (state.status === "closing" && state.requestId === event.requestId) {
        return UNKNOWN_ENGINE_OPEN_IDENTITY_STATE;
      }
      return state;
    case "invalidate":
      return state.status === "open"
        ? UNKNOWN_ENGINE_OPEN_IDENTITY_STATE
        : state;
  }
}
