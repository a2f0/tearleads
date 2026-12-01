export type DocumentPullBatchFlushState<Timer> =
  | { readonly status: "idle" }
  | { readonly status: "queued" }
  | { readonly status: "waiting"; readonly timer: Timer };

export type DocumentPullBatchFlushEvent<Timer> =
  | {
      readonly allSlotsAccountedFor: boolean;
      readonly queueLength: number;
      readonly type: "reconcile";
    }
  | { readonly timer: Timer; readonly type: "timer-armed" }
  | { readonly type: "microtask-fired" }
  | { readonly type: "timer-fired" };

export type DocumentPullBatchFlushEffect<Timer> =
  | { readonly kind: "arm-timer" }
  | { readonly kind: "cancel-timer"; readonly timer: Timer }
  | {
      readonly kind: "cancel-timer-and-queue-microtask";
      readonly timer: Timer;
    }
  | { readonly kind: "none" }
  | { readonly kind: "queue-microtask" };

function reconcileFlushState<Timer>(
  state: DocumentPullBatchFlushState<Timer>,
  allSlotsAccountedFor: boolean,
  queueLength: number,
): {
  readonly effect: DocumentPullBatchFlushEffect<Timer>;
  readonly nextState: DocumentPullBatchFlushState<Timer>;
} {
  if (queueLength === 0) {
    return state.status === "waiting"
      ? {
          effect: { kind: "cancel-timer", timer: state.timer },
          nextState: { status: "idle" },
        }
      : { effect: { kind: "none" }, nextState: state };
  }
  if (!allSlotsAccountedFor) {
    return state.status === "idle"
      ? { effect: { kind: "arm-timer" }, nextState: state }
      : { effect: { kind: "none" }, nextState: state };
  }
  if (state.status === "queued") {
    return { effect: { kind: "none" }, nextState: state };
  }
  if (state.status === "waiting") {
    return {
      effect: {
        kind: "cancel-timer-and-queue-microtask",
        timer: state.timer,
      },
      nextState: { status: "queued" },
    };
  }
  return {
    effect: { kind: "queue-microtask" },
    nextState: { status: "queued" },
  };
}

export function transitionDocumentPullBatchFlush<Timer>(
  state: DocumentPullBatchFlushState<Timer>,
  event: DocumentPullBatchFlushEvent<Timer>,
): {
  readonly effect: DocumentPullBatchFlushEffect<Timer>;
  readonly nextState: DocumentPullBatchFlushState<Timer>;
} {
  if (event.type === "microtask-fired" || event.type === "timer-fired") {
    return { effect: { kind: "none" }, nextState: { status: "idle" } };
  }
  if (event.type === "timer-armed") {
    return state.status === "idle"
      ? {
          effect: { kind: "none" },
          nextState: { status: "waiting", timer: event.timer },
        }
      : {
          effect: { kind: "cancel-timer", timer: event.timer },
          nextState: state,
        };
  }
  return reconcileFlushState(
    state,
    event.allSlotsAccountedFor,
    event.queueLength,
  );
}
