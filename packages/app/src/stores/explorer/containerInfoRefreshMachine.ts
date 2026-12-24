/** How long changes collect before the info on screen is loaded again. */
export const CONTAINER_INFO_COLLECT_MS = 500;
/** The shortest pause between a load and the next one that changes cause. */
export const CONTAINER_INFO_REST_MS = 5_000;
/** The longest pause before a load that failed is tried again. */
export const CONTAINER_INFO_MAX_RETRY_MS = 60_000;

/** Whether a load has read what it was to read. */
export type ContainerInfoLoadOutcome = "failed" | "loaded";

/** When the container info on screen is loaded again after a change. */
type ContainerInfoRefreshState =
  /**
   * What is on screen is up to date, as far as this page knows. Only right before
   * a load is tried again have `failures` loads failed in a row.
   */
  | { readonly failures: number; readonly status: "idle" }
  /** Something changed. More changes may follow before the load. */
  | { readonly status: "collecting" }
  /** A load is on its way. It may miss a change that comes meanwhile. */
  | {
      readonly changed: boolean;
      /** How many loads before it have failed in a row. */
      readonly failures: number;
      readonly load: object;
      readonly status: "loading";
    }
  /** A load has just ended. A change waits until the pause is over. */
  | { readonly changed: boolean; readonly status: "resting" }
  /** The last loads have failed. The next one follows after a pause that grows. */
  | { readonly failures: number; readonly status: "failed" };

type ContainerInfoRefreshEvent =
  | { readonly type: "changed" }
  | { readonly load: object; readonly type: "load-started" }
  | {
      readonly load: object;
      readonly outcome: ContainerInfoLoadOutcome;
      readonly type: "load-ended";
    }
  | { readonly type: "time-over" }
  | { readonly type: "stopped" };

const IDLE: ContainerInfoRefreshState = { failures: 0, status: "idle" };

function nextContainerInfoRefresh(
  state: ContainerInfoRefreshState,
  event: ContainerInfoRefreshEvent,
): ContainerInfoRefreshState {
  switch (event.type) {
    case "changed":
      if (state.status === "idle") return { status: "collecting" };
      return state.status === "loading" || state.status === "resting"
        ? { ...state, changed: true }
        : state;
    // It reads every change up to now, whatever it was started for.
    case "load-started":
      return {
        changed: false,
        failures: "failures" in state ? state.failures : 0,
        load: event.load,
        status: "loading",
      };
    case "load-ended":
      if (state.status !== "loading" || state.load !== event.load) return state;
      return event.outcome === "failed"
        ? { failures: state.failures + 1, status: "failed" }
        : { changed: state.changed, status: "resting" };
    case "time-over":
      return state.status === "failed"
        ? { failures: state.failures, status: "idle" }
        : IDLE;
    case "stopped":
      return IDLE;
  }
}

function isLoadDue(state: ContainerInfoRefreshState): boolean {
  return (
    state.status === "collecting" ||
    state.status === "failed" ||
    (state.status === "resting" && state.changed)
  );
}

/** How long a state lasts before its time is over, or `null` without an end. */
function durationOf(state: ContainerInfoRefreshState): number | null {
  switch (state.status) {
    case "idle":
    case "loading":
      return null;
    case "collecting":
      return CONTAINER_INFO_COLLECT_MS;
    case "resting":
      return CONTAINER_INFO_REST_MS;
    case "failed":
      return Math.min(
        CONTAINER_INFO_REST_MS * 2 ** (state.failures - 1),
        CONTAINER_INFO_MAX_RETRY_MS,
      );
  }
}

export interface ContainerInfoRefresh {
  /** Says that the info on screen may be out of date. */
  readonly changed: () => void;
  readonly stop: () => void;
  /** Runs a load of the info, for whatever reason it is loaded. */
  readonly track: (
    load: () => Promise<ContainerInfoLoadOutcome>,
  ) => Promise<void>;
}

/**
 * Calls `reload` once for changes that come close together, and never while the
 * info is loading. Calls it again, less and less often, while loads fail.
 * `reload` has to run its load through `track`.
 */
export function createContainerInfoRefresh(
  reload: () => void,
): ContainerInfoRefresh {
  let state = IDLE;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const send = (event: ContainerInfoRefreshEvent) => {
    const previous = state;
    state = nextContainerInfoRefresh(previous, event);
    if (state.status === previous.status && event.type !== "load-started") {
      return;
    }
    clearTimeout(timer);
    const duration = durationOf(state);
    if (duration !== null) {
      timer = setTimeout(() => send({ type: "time-over" }), duration);
    }
    if (event.type === "time-over" && isLoadDue(previous)) reload();
  };
  return {
    changed: () => send({ type: "changed" }),
    stop: () => send({ type: "stopped" }),
    track: async (load) => {
      const token = {};
      let outcome: ContainerInfoLoadOutcome = "failed";
      send({ load: token, type: "load-started" });
      try {
        outcome = await load();
      } finally {
        send({ load: token, outcome, type: "load-ended" });
      }
    },
  };
}
