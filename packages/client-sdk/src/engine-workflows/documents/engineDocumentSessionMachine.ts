export type EngineDocumentCloseMode = "exclusive" | "release";

export type EngineDocumentSessionState =
  | { readonly status: "idle" }
  | {
      readonly closeWhenDone: "none" | EngineDocumentCloseMode;
      readonly reopenAfterExclusive: boolean;
      /** It was open in an engine before, so it must not be created again. */
      readonly reopening?: true;
      readonly requestId: number;
      readonly status: "opening";
    }
  | {
      readonly sessionId: number;
      readonly status: "open";
    }
  | {
      readonly mode: EngineDocumentCloseMode;
      readonly reopenWhenDone: boolean;
      readonly requestId: number;
      readonly status: "closing";
    }
  | {
      readonly resumeWhenReleased: boolean;
      readonly status: "suspended";
    }
  /** Deleted while it was open here. Only a new store can create it again. */
  | { readonly status: "gone" };

export type EngineDocumentSessionEvent =
  | { readonly requestId: number; readonly type: "open-requested" }
  | {
      readonly nextRequestId: number;
      readonly requestId: number;
      readonly type: "open-succeeded";
    }
  | {
      /** The engine holds no such document. */
      readonly missing?: boolean;
      readonly requestId: number;
      readonly type: "open-failed";
    }
  /** Another engine serves this client. It has none of the open sessions. */
  | { readonly requestId: number; readonly type: "engine-restarted" }
  /** The engine does not know the session that was opened with `sessionId`. */
  | {
      readonly requestId: number;
      readonly sessionId: number;
      readonly type: "session-lost";
    }
  | { readonly requestId: number; readonly type: "close-requested" }
  | { readonly requestId: number; readonly type: "exclusive-close-requested" }
  | {
      readonly requestId: number;
      readonly retainHeld: boolean;
      readonly type: "exclusive-released";
    }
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

function openingTransition(requestId: number): EngineDocumentSessionTransition {
  return {
    effect: { kind: "dispatch-open", requestId },
    state: {
      closeWhenDone: "none",
      reopenAfterExclusive: false,
      requestId,
      status: "opening",
    },
  };
}

function reopeningTransition(
  requestId: number,
): EngineDocumentSessionTransition {
  return {
    effect: { kind: "dispatch-open", requestId },
    state: {
      closeWhenDone: "none",
      reopenAfterExclusive: false,
      reopening: true,
      requestId,
      status: "opening",
    },
  };
}

function closingTransition(
  requestId: number,
  mode: EngineDocumentCloseMode,
  reopenWhenDone = false,
): EngineDocumentSessionTransition {
  return {
    effect: { kind: "dispatch-close", requestId },
    state: { mode, reopenWhenDone, requestId, status: "closing" },
  };
}

function settleOpeningState(
  state: Extract<EngineDocumentSessionState, { status: "opening" }>,
  event: Extract<
    EngineDocumentSessionEvent,
    { readonly type: "open-failed" | "open-succeeded" }
  >,
): EngineDocumentSessionTransition {
  if (event.requestId !== state.requestId) {
    return { effect: NO_EFFECT, state };
  }
  if (event.type === "open-failed") {
    if (state.reopening && event.missing) {
      return { effect: NO_EFFECT, state: { status: "gone" } };
    }
    return state.closeWhenDone === "exclusive"
      ? {
          effect: NO_EFFECT,
          state: {
            resumeWhenReleased: state.reopenAfterExclusive,
            status: "suspended",
          },
        }
      : { effect: NO_EFFECT, state: { status: "idle" } };
  }
  if (state.closeWhenDone !== "none") {
    return closingTransition(
      event.nextRequestId,
      state.closeWhenDone,
      state.closeWhenDone === "exclusive" && state.reopenAfterExclusive,
    );
  }
  return {
    effect: NO_EFFECT,
    state: { sessionId: event.requestId, status: "open" },
  };
}

function transitionOpeningState(
  state: Extract<EngineDocumentSessionState, { status: "opening" }>,
  event: EngineDocumentSessionEvent,
): EngineDocumentSessionTransition {
  if (event.type === "open-requested") {
    if (state.closeWhenDone === "release") {
      return { effect: NO_EFFECT, state: { ...state, closeWhenDone: "none" } };
    }
    if (state.closeWhenDone === "exclusive" && !state.reopenAfterExclusive) {
      return {
        effect: NO_EFFECT,
        state: { ...state, reopenAfterExclusive: true },
      };
    }
    return { effect: NO_EFFECT, state };
  }
  if (event.type === "close-requested") {
    return state.closeWhenDone === "none"
      ? { effect: NO_EFFECT, state: { ...state, closeWhenDone: "release" } }
      : { effect: NO_EFFECT, state: { ...state, reopenAfterExclusive: false } };
  }
  if (event.type === "exclusive-close-requested") {
    return {
      effect: NO_EFFECT,
      state: { ...state, closeWhenDone: "exclusive" },
    };
  }
  if (event.type === "open-succeeded" || event.type === "open-failed") {
    return settleOpeningState(state, event);
  }
  if (event.type === "engine-restarted") {
    // The engine before this one may have taken the request and never answers.
    return {
      effect: { kind: "dispatch-open", requestId: event.requestId },
      state: { ...state, requestId: event.requestId },
    };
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
  if (event.type === "exclusive-close-requested") {
    return state.mode === "exclusive"
      ? { effect: NO_EFFECT, state }
      : { effect: NO_EFFECT, state: { ...state, mode: "exclusive" } };
  }
  if (event.type === "close-settled" && event.requestId === state.requestId) {
    if (state.mode === "exclusive") {
      return {
        effect: NO_EFFECT,
        state: {
          resumeWhenReleased: state.reopenWhenDone,
          status: "suspended",
        },
      };
    }
    return state.reopenWhenDone
      ? openingTransition(event.nextRequestId)
      : { effect: NO_EFFECT, state: { status: "idle" } };
  }
  return { effect: NO_EFFECT, state };
}

function transitionSuspendedState(
  state: Extract<EngineDocumentSessionState, { status: "suspended" }>,
  event: EngineDocumentSessionEvent,
): EngineDocumentSessionTransition {
  if (event.type === "open-requested") {
    return state.resumeWhenReleased
      ? { effect: NO_EFFECT, state }
      : { effect: NO_EFFECT, state: { ...state, resumeWhenReleased: true } };
  }
  if (event.type === "close-requested") {
    return state.resumeWhenReleased
      ? { effect: NO_EFFECT, state: { ...state, resumeWhenReleased: false } }
      : { effect: NO_EFFECT, state };
  }
  if (event.type === "exclusive-released") {
    return state.resumeWhenReleased || event.retainHeld
      ? openingTransition(event.requestId)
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
      if (event.type === "open-requested") {
        return openingTransition(event.requestId);
      }
      if (event.type === "exclusive-close-requested") {
        return {
          effect: NO_EFFECT,
          state: { resumeWhenReleased: false, status: "suspended" },
        };
      }
      return { effect: NO_EFFECT, state };
    case "opening":
      return transitionOpeningState(state, event);
    case "open":
      if (event.type === "close-requested") {
        return closingTransition(event.requestId, "release");
      }
      if (event.type === "exclusive-close-requested") {
        return closingTransition(event.requestId, "exclusive");
      }
      if (
        event.type === "engine-restarted" ||
        (event.type === "session-lost" && event.sessionId === state.sessionId)
      ) {
        return reopeningTransition(event.requestId);
      }
      return { effect: NO_EFFECT, state };
    case "closing":
      return transitionClosingState(state, event);
    case "suspended":
      return transitionSuspendedState(state, event);
    case "gone":
      return { effect: NO_EFFECT, state };
  }
}
