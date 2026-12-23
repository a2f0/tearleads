/** How long changes collect before the info on screen is loaded again. */
export const CONTAINER_INFO_COLLECT_MS = 500;
/** The shortest pause between a load and the next one that changes cause. */
export const CONTAINER_INFO_REST_MS = 5_000;

/** When the container info on screen is loaded again after a change. */
type ContainerInfoRefreshState =
  /** What is on screen is up to date, as far as this page knows. */
  | { readonly status: "idle" }
  /** Something changed. More changes may follow before the load. */
  | { readonly status: "collecting" }
  /** A load is on its way. It may miss a change that comes meanwhile. */
  | {
      readonly changed: boolean;
      readonly load: object;
      readonly status: "loading";
    }
  /** A load has just ended. A change waits until the pause is over. */
  | { readonly changed: boolean; readonly status: "resting" };

type ContainerInfoRefreshEvent =
  | { readonly type: "changed" }
  | { readonly load: object; readonly type: "load-started" }
  | { readonly load: object; readonly type: "load-ended" }
  | { readonly type: "time-over" }
  | { readonly type: "stopped" };

const IDLE: ContainerInfoRefreshState = { status: "idle" };

function nextContainerInfoRefresh(
  state: ContainerInfoRefreshState,
  event: ContainerInfoRefreshEvent,
): ContainerInfoRefreshState {
  switch (event.type) {
    case "changed":
      if (state.status === "idle") return { status: "collecting" };
      return state.status === "collecting"
        ? state
        : { ...state, changed: true };
    // It reads every change up to now, whatever it was started for.
    case "load-started":
      return { changed: false, load: event.load, status: "loading" };
    case "load-ended":
      return state.status === "loading" && state.load === event.load
        ? { changed: state.changed, status: "resting" }
        : state;
    case "time-over":
    case "stopped":
      return IDLE;
  }
}

function isLoadDue(state: ContainerInfoRefreshState): boolean {
  return (
    state.status === "collecting" ||
    (state.status === "resting" && state.changed)
  );
}

export interface ContainerInfoRefresh {
  /** Says that the info on screen may be out of date. */
  readonly changed: () => void;
  readonly stop: () => void;
  /** Runs a load of the info, for whatever reason it is loaded. */
  readonly track: (load: () => Promise<void>) => Promise<void>;
}

/**
 * Calls `reload` once for changes that come close together, and never while the
 * info is loading. `reload` has to run its load through `track`.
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
    if (state.status === "collecting" || state.status === "resting") {
      timer = setTimeout(
        () => send({ type: "time-over" }),
        state.status === "collecting"
          ? CONTAINER_INFO_COLLECT_MS
          : CONTAINER_INFO_REST_MS,
      );
    }
    if (event.type === "time-over" && isLoadDue(previous)) reload();
  };
  return {
    changed: () => send({ type: "changed" }),
    stop: () => send({ type: "stopped" }),
    track: async (load) => {
      const token = {};
      send({ load: token, type: "load-started" });
      try {
        await load();
      } finally {
        send({ load: token, type: "load-ended" });
      }
    },
  };
}
