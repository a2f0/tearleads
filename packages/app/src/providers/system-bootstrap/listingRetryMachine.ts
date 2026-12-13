// The upload check's wait for an account that could not say what it holds,
// as an explicit machine. A listing that cannot answer changes nothing in the
// tree, so only a pause brings the next ask; each unanswered ask in a row
// makes the pause longer. Nothing here touches React or timers: the hook that
// owns the machine starts a timer on entering `pausing`.

interface ListingRetryCounts {
  /** Pauses begun so far; tags a pause, so only it can end itself. */
  readonly pauses: number;
  /** Pauses that ran to their end: each one asks the account again. */
  readonly turn: number;
}

export type ListingRetryState =
  /** Asking cannot succeed: signed out, offline or disabled. */
  | ({ readonly status: "inactive" } & ListingRetryCounts)
  /** Nothing is pending. */
  | ({
      readonly status: "idle";
      readonly unansweredAsks: number;
    } & ListingRetryCounts)
  /** One pause runs, however many asks went unanswered meanwhile. */
  | ({
      readonly status: "pausing";
      readonly unansweredAsks: number;
    } & ListingRetryCounts);

export type ListingRetryEvent =
  /** Asking can succeed again. */
  | { readonly type: "activated" }
  /** Asking cannot succeed now: drop any pause and start the pauses over. */
  | { readonly type: "deactivated" }
  /** A listing could not answer: pause, then ask again. */
  | { readonly type: "unanswered" }
  /** The account answered: the next unanswered ask starts its pauses over. */
  | { readonly type: "answered" }
  /** The pause tagged `pause` ended. */
  | { readonly type: "pause-ended"; readonly pause: number };

export function initialListingRetryState(active: boolean): ListingRetryState {
  return active
    ? { pauses: 0, status: "idle", turn: 0, unansweredAsks: 0 }
    : { pauses: 0, status: "inactive", turn: 0 };
}

/**
 * Pure transition. Returns the same reference when an event changes nothing,
 * so a repeated event neither re-renders nor restarts the pause.
 */
export function transitionListingRetry(
  state: ListingRetryState,
  event: ListingRetryEvent,
): ListingRetryState {
  const { pauses, turn } = state;
  switch (event.type) {
    case "activated":
      return state.status === "inactive"
        ? { pauses, status: "idle", turn, unansweredAsks: 0 }
        : state;
    case "deactivated":
      return state.status === "inactive"
        ? state
        : { pauses, status: "inactive", turn };
    case "unanswered":
      // An ask that settles after the scope went inactive starts no pause.
      return state.status === "idle"
        ? {
            pauses: pauses + 1,
            status: "pausing",
            turn,
            unansweredAsks: state.unansweredAsks + 1,
          }
        : state;
    case "answered":
      // During a pause another folder's answer says nothing about the ask
      // the pause is for.
      return state.status === "idle" && state.unansweredAsks > 0
        ? { pauses, status: "idle", turn, unansweredAsks: 0 }
        : state;
    case "pause-ended":
      // Only the pause the state is in ends it: a timer left from a pause
      // that was dropped carries another tag.
      return state.status === "pausing" && event.pause === pauses
        ? {
            pauses,
            status: "idle",
            turn: turn + 1,
            unansweredAsks: state.unansweredAsks,
          }
        : state;
    default:
      return assertNever(event);
  }
}

function assertNever(value: never): never {
  throw new Error(`Unhandled listing retry event: ${JSON.stringify(value)}`);
}
