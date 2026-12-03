/**
 * Explicit state machine for a stale-bundle heal the server refused because
 * this device's history is behind the committed frontier
 * (`document_sync_checkpoint_coverage_conflict`).
 *
 * A heal sends a rotation baseline built from the local document, and a
 * refused request serves no update, so sending the heal again can never
 * succeed. The device answers the first refusal with one pull-only pass and
 * heals again from the longer history. One pull is enough for an honest
 * server: no ordinary write commits while the bundle is stale, so the
 * committed frontier moves only through another member's heal, which leaves
 * nothing to heal.
 */
export type HealCatchUpState =
  | { readonly status: "current" }
  /** A heal was refused: the next pass withholds queued writes and pulls. */
  | { readonly status: "pull_needed" }
  /** The pull drained: the next pass sends the queued writes and heals. */
  | { readonly status: "caught_up" };

export type HealCatchUpEvent =
  | { readonly type: "heal_refused" }
  | { readonly type: "pull_settled" }
  | { readonly type: "write_pass_settled" }
  | { readonly type: "reset" };

export interface HealCatchUpTransition {
  readonly state: HealCatchUpState;
  /**
   * True when the transition requires scheduling a follow-up sync pass. For
   * `heal_refused` it also says the refusal is answered by that pass, so it
   * is not a terminal failure.
   */
  readonly requestSync: boolean;
}

export const INITIAL_HEAL_CATCH_UP_STATE: HealCatchUpState = {
  status: "current",
};

/** True when a sync pass must withhold queued writes and run pull-only. */
export function shouldPullBeforeHeal(state: HealCatchUpState): boolean {
  return state.status === "pull_needed";
}

/** Pure transition function for {@link HealCatchUpState}. */
export function transitionHealCatchUp(
  state: HealCatchUpState,
  event: HealCatchUpEvent,
): HealCatchUpTransition {
  switch (event.type) {
    case "reset":
    case "write_pass_settled":
      return { requestSync: false, state: INITIAL_HEAL_CATCH_UP_STATE };
    case "heal_refused":
      // Refused again straight after a drained pull: pulling did not help, so
      // the refusal is terminal for this pass. The next trigger pulls once
      // more before it heals, and nothing here re-arms itself.
      return {
        requestSync: state.status === "current",
        state: { status: "pull_needed" },
      };
    case "pull_settled":
      return state.status === "pull_needed"
        ? { requestSync: true, state: { status: "caught_up" } }
        : { requestSync: false, state };
  }
}
