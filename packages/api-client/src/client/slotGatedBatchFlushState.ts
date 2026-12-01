export type SlotGatedBatchFlushState<Timer> =
  | { readonly status: "idle" }
  | { readonly status: "queued" }
  | { readonly status: "waiting"; readonly timer: Timer };

export type SlotGatedBatchFlushEvent<Timer> =
  | {
      readonly allSlotsAccountedFor: boolean;
      readonly queueLength: number;
      readonly type: "reconcile";
    }
  | { readonly timer: Timer; readonly type: "timer-armed" }
  | { readonly type: "microtask-fired" }
  | { readonly type: "timer-fired" };

export type SlotGatedBatchFlushEffect<Timer> =
  | { readonly kind: "arm-timer" }
  | { readonly kind: "cancel-timer"; readonly timer: Timer }
  | {
      readonly kind: "cancel-timer-and-queue-microtask";
      readonly timer: Timer;
    }
  | { readonly kind: "none" }
  | { readonly kind: "queue-microtask" };

function reconcileFlushState<Timer>(
  state: SlotGatedBatchFlushState<Timer>,
  allSlotsAccountedFor: boolean,
  queueLength: number,
): {
  readonly effect: SlotGatedBatchFlushEffect<Timer>;
  readonly nextState: SlotGatedBatchFlushState<Timer>;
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

export function transitionSlotGatedBatchFlush<Timer>(
  state: SlotGatedBatchFlushState<Timer>,
  event: SlotGatedBatchFlushEvent<Timer>,
): {
  readonly effect: SlotGatedBatchFlushEffect<Timer>;
  readonly nextState: SlotGatedBatchFlushState<Timer>;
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
