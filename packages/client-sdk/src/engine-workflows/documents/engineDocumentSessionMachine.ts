export type EngineDocumentCloseMode = "exclusive" | "release";

export type EngineDocumentSessionState =
  | {
      readonly reopening?: true;
      readonly status: "idle";
    }
  | {
      readonly closeWhenDone: "none" | EngineDocumentCloseMode;
      /** The first write to an unstored document creates it. */
      readonly creating?: true;
      readonly reopenAfterExclusive: boolean;
      /**
       * It was open in an engine before, so it must not be created again. This
       * holds until it is open once more, however many attempts that takes.
       */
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
      readonly reopening?: true;
      readonly resumeWhenReleased: boolean;
      readonly status: "suspended";
    }
  /** The engine holds no such document yet. The first write creates it. */
  | { readonly status: "unstored" }
  /** Deleted while it was open here. Only a new store can create it again. */
  | { readonly status: "gone" };

/**
 * "missing": the engine holds no such document. "unstored": nor does it, and the
 * first write is to create it. The others say nothing of it.
 */
export type EngineDocumentOpenFailure =
  | "engine-lost"
  | "missing"
  | "refused"
  | "unstored";

export type EngineDocumentSessionEvent =
  | { readonly requestId: number; readonly type: "open-requested" }
  /** Something is to be written, so an unstored document has to be created. */
  | { readonly requestId: number; readonly type: "create-requested" }
  | {
      readonly nextRequestId: number;
      readonly requestId: number;
      readonly type: "open-succeeded";
    }
  | {
      readonly cause: EngineDocumentOpenFailure;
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

interface Reopening {
  readonly reopening?: true;
}

const CREATING = { creating: true } as const;
const WAS_OPEN: Reopening = { reopening: true };
const NEVER_OPEN: Reopening = {};

function openingTransition(
  requestId: number,
  { reopening }: Reopening,
): EngineDocumentSessionTransition {
  return {
    effect: { kind: "dispatch-open", requestId },
    state: {
      closeWhenDone: "none",
      reopenAfterExclusive: false,
      ...(reopening ? { reopening } : {}),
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
    if (state.reopening && event.cause === "missing") {
      return { effect: NO_EFFECT, state: { status: "gone" } };
    }
    if (event.cause === "unstored" && state.closeWhenDone === "none") {
      return { effect: NO_EFFECT, state: { status: "unstored" } };
    }
    const reopening = state.reopening ? WAS_OPEN : NEVER_OPEN;
    return state.closeWhenDone === "exclusive"
      ? {
          effect: NO_EFFECT,
          state: {
            ...reopening,
            resumeWhenReleased: state.reopenAfterExclusive,
            status: "suspended",
          },
        }
      : { effect: NO_EFFECT, state: { ...reopening, status: "idle" } };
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
    if (state.closeWhenDone !== "none") {
      // It was only awaited to be closed, and the new engine has it closed.
      return settleOpeningState(state, {
        cause: "engine-lost",
        requestId: state.requestId,
        type: "open-failed",
      });
    }
    // The engine before this one may have taken the request and never answers.
    return {
      effect: { kind: "dispatch-open", requestId: event.requestId },
      state: { ...state, requestId: event.requestId },
    };
  }
  return { effect: NO_EFFECT, state };
}

function transitionUnstoredState(
  state: Extract<EngineDocumentSessionState, { status: "unstored" }>,
  event: EngineDocumentSessionEvent,
): EngineDocumentSessionTransition {
  switch (event.type) {
    // Somebody else may have stored it, or another engine may know it.
    case "open-requested":
    case "engine-restarted":
      return openingTransition(event.requestId, NEVER_OPEN);
    case "create-requested": {
      const next = openingTransition(event.requestId, NEVER_OPEN);
      return { ...next, state: { ...next.state, ...CREATING } };
    }
    case "close-requested":
      return { effect: NO_EFFECT, state: { status: "idle" } };
    case "exclusive-close-requested":
      return {
        effect: NO_EFFECT,
        state: { resumeWhenReleased: false, status: "suspended" },
      };
    default:
      return { effect: NO_EFFECT, state };
  }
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
    // Only an open session is ever closed.
    if (state.mode === "exclusive") {
      return {
        effect: NO_EFFECT,
        state: {
          ...WAS_OPEN,
          resumeWhenReleased: state.reopenWhenDone,
          status: "suspended",
        },
      };
    }
    return state.reopenWhenDone
      ? openingTransition(event.nextRequestId, WAS_OPEN)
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
      ? openingTransition(event.requestId, state)
      : {
          effect: NO_EFFECT,
          state: {
            ...(state.reopening ? WAS_OPEN : NEVER_OPEN),
            status: "idle",
          },
        };
  }
  return { effect: NO_EFFECT, state };
}

export function transitionEngineDocumentSession(
  state: EngineDocumentSessionState,
  event: EngineDocumentSessionEvent,
): EngineDocumentSessionTransition {
  if (event.type === "create-requested" && state.status !== "unstored") {
    // Only an opening tells whether there is something to create.
    return transitionEngineDocumentSession(state, {
      ...event,
      type: "open-requested",
    });
  }
  switch (state.status) {
    case "idle":
      if (event.type === "open-requested") {
        return openingTransition(event.requestId, state);
      }
      if (event.type === "exclusive-close-requested") {
        return {
          effect: NO_EFFECT,
          state: { ...state, resumeWhenReleased: false, status: "suspended" },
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
        return openingTransition(event.requestId, WAS_OPEN);
      }
      return { effect: NO_EFFECT, state };
    case "closing":
      return transitionClosingState(state, event);
    case "suspended":
      return transitionSuspendedState(state, event);
    case "unstored":
      return transitionUnstoredState(state, event);
    case "gone":
      return { effect: NO_EFFECT, state };
  }
}
