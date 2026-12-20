import {
  type EngineKeyRotationEvent,
  type EngineKeyRotationState,
  INITIAL_ENGINE_KEY_ROTATION_STATE,
  isCheckingKeyRotation,
  type KeyRotationCheck,
  type KeyRotationOutcome,
  type KeyRotationTiming,
  nextKeyRotationCheckAt,
  transitionEngineKeyRotation,
} from "./engineKeyRotationMachine";

/** Runs the checks of one organization when they are due. */
export interface KeyRotationFollower {
  dispatch(event: EngineKeyRotationEvent): void;
}

export function createKeyRotationFollower(options: {
  readonly logError: (message: string, error: unknown) => void;
  readonly runCheck: (check: KeyRotationCheck) => Promise<KeyRotationOutcome>;
  readonly timing: KeyRotationTiming;
}): KeyRotationFollower {
  const { logError, runCheck, timing } = options;
  let state: EngineKeyRotationState = INITIAL_ENGINE_KEY_ROTATION_STATE;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const start = (check: KeyRotationCheck) => {
    void runCheck(check)
      .catch((error: unknown) => {
        // The state keeps it due; an overtaken check has nobody left to tell.
        if (isCheckingKeyRotation(state, check))
          logError("Failed to rotate keys after a removal", error);
        return "failed" as const;
      })
      .then((outcome) => dispatch({ check, outcome, type: "check-finished" }));
  };
  const dispatch = (event: EngineKeyRotationEvent) => {
    const previous = state;
    // Every wait is within this page, so a changed wall clock must not move it.
    const now = performance.now();
    state = transitionEngineKeyRotation(previous, event, now, timing);
    // A timer may fire a moment early; the check is still due, so wait again.
    if (state === previous && event.type !== "time-passed") return;
    clearTimeout(timer);
    const nextAt = nextKeyRotationCheckAt(state, timing);
    if (nextAt !== null) {
      timer = setTimeout(
        () => dispatch({ type: "time-passed" }),
        Math.max(0, nextAt - now),
      );
    }
    if (
      state.status === "checking" &&
      !isCheckingKeyRotation(previous, state.check)
    )
      start(state.check);
  };
  return { dispatch };
}
