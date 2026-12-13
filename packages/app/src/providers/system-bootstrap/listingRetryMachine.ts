// The upload check's wait for an account that could not say what it holds,
// as an explicit machine. A listing that cannot answer changes nothing in the
// tree, so only a pause brings the next ask; each unanswered ask in a row
// makes the pause longer. Nothing here touches React or timers: the hook that
// owns the machine starts a timer on entering `pausing`.

export type ListingRetryState =
  /** Nothing is pending. `turn` counts the pauses that have ended. */
  | {
      readonly status: "idle";
      readonly turn: number;
      readonly unansweredAsks: number;
    }
  /** One pause runs, however many asks went unanswered meanwhile. */
  | {
      readonly status: "pausing";
      readonly turn: number;
      readonly unansweredAsks: number;
    };

export type ListingRetryEvent =
  /** A listing could not answer: pause, then ask again. */
  | { readonly type: "unanswered" }
  /** The account answered: the next unanswered ask starts its pauses over. */
  | { readonly type: "answered" }
  /** The pause that began in `turn` ended. */
  | { readonly type: "pause-ended"; readonly turn: number }
  /** Asking cannot succeed now (signed out, offline, disabled): forget it. */
  | { readonly type: "reset" };

export const INITIAL_LISTING_RETRY_STATE: ListingRetryState = {
  status: "idle",
  turn: 0,
  unansweredAsks: 0,
};

/**
 * Pure transition. Returns the same reference when an event changes nothing,
 * so a repeated event neither re-renders nor restarts the pause.
 */
export function transitionListingRetry(
  state: ListingRetryState,
  event: ListingRetryEvent,
): ListingRetryState {
  switch (event.type) {
    case "unanswered":
      return state.status === "pausing"
        ? state
        : {
            status: "pausing",
            turn: state.turn,
            unansweredAsks: state.unansweredAsks + 1,
          };
    case "answered":
      // During a pause another folder's answer says nothing about the ask
      // the pause is for.
      return state.status === "pausing" || state.unansweredAsks === 0
        ? state
        : { status: "idle", turn: state.turn, unansweredAsks: 0 };
    case "pause-ended":
      // Only the pause the state is in ends it: a timer left from an earlier
      // pause carries another turn.
      return state.status === "pausing" && event.turn === state.turn
        ? {
            status: "idle",
            turn: state.turn + 1,
            unansweredAsks: state.unansweredAsks,
          }
        : state;
    case "reset":
      return state.status === "idle" && state.unansweredAsks === 0
        ? state
        : { status: "idle", turn: state.turn, unansweredAsks: 0 };
    default:
      return assertNever(event);
  }
}

function assertNever(value: never): never {
  throw new Error(`Unhandled listing retry event: ${JSON.stringify(value)}`);
}
