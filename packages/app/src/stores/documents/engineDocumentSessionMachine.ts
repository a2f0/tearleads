export type EngineDocumentSessionState =
  | { readonly status: "idle" }
  | {
      readonly closeWhenDone: boolean;
      readonly requestId: number;
      readonly status: "opening";
    }
  | {
      readonly sessionId: number;
      readonly status: "open";
    }
  | {
      readonly reopenWhenDone: boolean;
      readonly requestId: number;
      readonly status: "closing";
    };

export type EngineDocumentSessionEvent =
  | { readonly requestId: number; readonly type: "open-requested" }
  | {
      readonly nextRequestId: number;
      readonly requestId: number;
      readonly type: "open-succeeded";
    }
  | { readonly requestId: number; readonly type: "open-failed" }
  | { readonly requestId: number; readonly type: "close-requested" }
  | {
      readonly nextRequestId: number;
      readonly requestId: number;
      readonly type: "close-settled";
    };

export type EngineDocumentSessionEffect =
  | { readonly kind: "none" }
  | { readonly kind: "dispatch-open"; readonly requestId: number }
  | { readonly kind: "dispatch-close"; readonly requestId: number };

export interface EngineDocumentSessionTransition {
  readonly effect: EngineDocumentSessionEffect;
  readonly state: EngineDocumentSessionState;
}

export const INITIAL_ENGINE_DOCUMENT_SESSION_STATE: EngineDocumentSessionState =
  {
    status: "idle",
  };

const NO_EFFECT: EngineDocumentSessionEffect = { kind: "none" };

function transitionOpeningState(
  state: Extract<EngineDocumentSessionState, { status: "opening" }>,
  event: EngineDocumentSessionEvent,
): EngineDocumentSessionTransition {
  if (event.type === "open-requested") {
    return state.closeWhenDone
      ? { effect: NO_EFFECT, state: { ...state, closeWhenDone: false } }
      : { effect: NO_EFFECT, state };
  }
  if (event.type === "close-requested") {
    return state.closeWhenDone
      ? { effect: NO_EFFECT, state }
      : { effect: NO_EFFECT, state: { ...state, closeWhenDone: true } };
  }
  if (event.type === "open-succeeded" && event.requestId === state.requestId) {
    return state.closeWhenDone
      ? {
          effect: { kind: "dispatch-close", requestId: event.nextRequestId },
          state: {
            reopenWhenDone: false,
            requestId: event.nextRequestId,
            status: "closing",
          },
        }
      : {
          effect: NO_EFFECT,
          state: { sessionId: event.requestId, status: "open" },
        };
  }
  if (event.type === "open-failed" && event.requestId === state.requestId) {
    return { effect: NO_EFFECT, state: { status: "idle" } };
  }
  return { effect: NO_EFFECT, state };
}

function transitionClosingState(
  state: Extract<EngineDocumentSessionState, { status: "closing" }>,
  event: EngineDocumentSessionEvent,
): EngineDocumentSessionTransition {
  if (event.type === "open-requested") {
    return state.reopenWhenDone
      ? { effect: NO_EFFECT, state }
      : { effect: NO_EFFECT, state: { ...state, reopenWhenDone: true } };
  }
  if (event.type === "close-requested") {
    return state.reopenWhenDone
      ? { effect: NO_EFFECT, state: { ...state, reopenWhenDone: false } }
      : { effect: NO_EFFECT, state };
  }
  if (event.type === "close-settled" && event.requestId === state.requestId) {
    return state.reopenWhenDone
      ? {
          effect: { kind: "dispatch-open", requestId: event.nextRequestId },
          state: {
            closeWhenDone: false,
            requestId: event.nextRequestId,
            status: "opening",
          },
        }
      : { effect: NO_EFFECT, state: { status: "idle" } };
  }
  return { effect: NO_EFFECT, state };
}

export function transitionEngineDocumentSession(
  state: EngineDocumentSessionState,
  event: EngineDocumentSessionEvent,
): EngineDocumentSessionTransition {
  switch (state.status) {
    case "idle":
      return event.type === "open-requested"
        ? {
            effect: { kind: "dispatch-open", requestId: event.requestId },
            state: {
              closeWhenDone: false,
              requestId: event.requestId,
              status: "opening",
            },
          }
        : { effect: NO_EFFECT, state };
    case "opening":
      return transitionOpeningState(state, event);
    case "open":
      return event.type === "close-requested"
        ? {
            effect: { kind: "dispatch-close", requestId: event.requestId },
            state: {
              reopenWhenDone: false,
              requestId: event.requestId,
              status: "closing",
            },
          }
        : { effect: NO_EFFECT, state };
    case "closing":
      return transitionClosingState(state, event);
  }
}
