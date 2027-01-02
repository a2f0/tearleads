import type {
  EngineDocumentSessionEvent,
  EngineDocumentSessionState,
} from "./engineDocumentSessionMachine";
import type {
  EngineDocumentOpenOutcome,
  EngineDocumentStoreState,
} from "./engineDocumentStoreState";

function flushOpenWaiters(
  state: EngineDocumentStoreState,
  outcome: EngineDocumentOpenOutcome,
): void {
  const waiters = state.openWaiters.splice(0, state.openWaiters.length);
  for (const { resolve } of waiters) resolve(outcome);
}

/** The outcome for everybody who waits for a document that is not open now. */
function closedOutcome(
  event: EngineDocumentSessionEvent,
): EngineDocumentOpenOutcome {
  const isEngineLost =
    event.type === "engine-restarted" ||
    (event.type === "open-failed" && event.cause === "engine-lost");
  return isEngineLost ? "engine-lost" : "failed";
}

function flushCloseWaiters(state: EngineDocumentStoreState): void {
  const waiters = state.closeWaiters.splice(0, state.closeWaiters.length);
  for (const resolve of waiters) resolve();
}

/** What everybody who waits for the document to open is told now, if anything. */
function openOutcomeOf(
  state: EngineDocumentSessionState,
  event: EngineDocumentSessionEvent,
): EngineDocumentOpenOutcome | null {
  switch (state.status) {
    case "open":
    case "unstored":
      return state.status;
    case "idle":
    case "gone":
      return closedOutcome(event);
    case "closing":
      return state.mode === "release" && !state.reopenWhenDone
        ? "failed"
        : null;
    default:
      return null;
  }
}

/** Answers those who wait for the session to open or to be closed. */
export function flushDocumentWaiters(
  state: EngineDocumentStoreState,
  event: EngineDocumentSessionEvent,
): void {
  const { sessionState } = state;
  const outcome = openOutcomeOf(sessionState, event);
  if (outcome) flushOpenWaiters(state, outcome);
  if (["gone", "idle", "suspended"].includes(sessionState.status)) {
    flushCloseWaiters(state);
  }
}
