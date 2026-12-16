/** What the engine asks of a host that holds `token`. */
export type EngineRenewalNeed =
  | {
      readonly kind: "collect";
      readonly token: string;
      readonly workflowId: number;
    }
  | { readonly kind: "sign-in"; readonly token: string };

export type EngineRenewalFollowerState =
  /** The first status was asked for while the host held `token`. */
  | { readonly status: "reading"; readonly token: string | null }
  | { readonly status: "idle" }
  /** Work for `need` is under way; the same object tags its result. */
  | { readonly status: "settling"; readonly need: EngineRenewalNeed }
  | { readonly status: "settled"; readonly need: EngineRenewalNeed }
  | { readonly status: "stopped" };

export type EngineRenewalFollowerEvent =
  | {
      readonly type: "status-read";
      readonly need: EngineRenewalNeed | null;
      readonly token: string | null;
    }
  | { readonly type: "status-pushed"; readonly need: EngineRenewalNeed | null }
  | {
      readonly type: "settled";
      readonly need: EngineRenewalNeed;
      /** The token the host holds now. */
      readonly token: string | null;
    }
  | { readonly type: "unsettled"; readonly need: EngineRenewalNeed }
  | { readonly type: "stopped" };

const IDLE: EngineRenewalFollowerState = { status: "idle" };

function sameNeed(left: EngineRenewalNeed, right: EngineRenewalNeed): boolean {
  if (left.token !== right.token) return false;
  return left.kind === "collect"
    ? right.kind === "collect" && left.workflowId === right.workflowId
    : right.kind === "sign-in";
}

/** Whether `need` is the one under way, rather than one overtaken since. */
export function isSettling(
  state: EngineRenewalFollowerState,
  need: EngineRenewalNeed,
): boolean {
  return state.status === "settling" && state.need === need;
}

/** Status repeats on every sync step; acts once per need. */
function onStatusPushed(
  state: EngineRenewalFollowerState,
  need: EngineRenewalNeed | null,
): EngineRenewalFollowerState {
  // A claim under way goes on even when the engine renews again: the token it
  // brings is this host's proof for collecting the next session.
  if (!need) return state.status === "reading" ? IDLE : state;
  const known = "need" in state && sameNeed(state.need, need);
  return known ? state : { need, status: "settling" };
}

/**
 * A collected result stays in the status, so it is also done for the token it
 * brought. A later session may need a sign-in of its own.
 */
function settledNeed(
  need: EngineRenewalNeed,
  token: string | null,
): EngineRenewalNeed {
  return need.kind === "collect" && token ? { ...need, token } : need;
}

/** Pure transition; events that do not apply leave the state unchanged. */
export function transitionEngineRenewalFollower(
  state: EngineRenewalFollowerState,
  event: EngineRenewalFollowerEvent,
): EngineRenewalFollowerState {
  if (state.status === "stopped") return state;
  switch (event.type) {
    case "status-read":
      // The answer says nothing once a newer status or session has arrived.
      if (state.status !== "reading") return state;
      return onStatusPushed(
        state,
        event.token === state.token ? event.need : null,
      );
    case "status-pushed":
      return onStatusPushed(state, event.need);
    case "settled":
      return isSettling(state, event.need)
        ? { need: settledNeed(event.need, event.token), status: "settled" }
        : state;
    case "unsettled":
      // The next status tries again.
      return isSettling(state, event.need) ? IDLE : state;
    case "stopped":
      return { status: "stopped" };
  }
}
