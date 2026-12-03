import {
  type HealCatchUpEvent,
  type HealCatchUpState,
  INITIAL_HEAL_CATCH_UP_STATE,
  shouldPullBeforeHeal,
  transitionHealCatchUp,
} from "./healCatchUpMachine";

/**
 * Each syncing document's heal catch-up state, keyed by the object that owns
 * its sync: a document store's state, or a folder's metadata state. It lives
 * as long as that object and is never persisted: a restart heals again, is
 * refused again, and pulls.
 */
const healCatchUpByOwner = new WeakMap<object, HealCatchUpState>();

function getState(owner: object): HealCatchUpState {
  return healCatchUpByOwner.get(owner) ?? INITIAL_HEAL_CATCH_UP_STATE;
}

function applyTransition(owner: object, event: HealCatchUpEvent): boolean {
  const next = transitionHealCatchUp(getState(owner), event);
  if (next.state.status === "current") {
    healCatchUpByOwner.delete(owner);
  } else {
    healCatchUpByOwner.set(owner, next.state);
  }
  return next.requestSync;
}

/** Whether the owner's next pass withholds queued writes to pull first. */
export function isHealPullNeeded(owner: object): boolean {
  return shouldPullBeforeHeal(getState(owner));
}

/**
 * Records a heal the server refused for coverage. True when a pull-only pass
 * answers it, which the caller then requests; false when a pull already ran
 * and the refusal stands as a terminal failure.
 */
export function recordHealRefused(owner: object): boolean {
  return applyTransition(owner, { type: "heal_refused" });
}

export function resetHealCatchUp(owner: object): void {
  applyTransition(owner, { type: "reset" });
}

/**
 * Settles a finished pass; true when it owes a follow-up pass. Only a pass
 * that landed writes starts over, by settling a queued update or having its
 * heal's baseline accepted: a pass that sent none (a revalidation, an
 * attachment pull, a page of a longer pull) is a pull, and counts as the one
 * owed only once it drains.
 */
export function settleHealCatchUpAfterSync(input: {
  readonly owner: object;
  readonly pullComplete: boolean;
  readonly writesDeferred: boolean | undefined;
  readonly writesLanded: boolean;
}): boolean {
  if (!input.writesDeferred && input.writesLanded) {
    return applyTransition(input.owner, { type: "write_pass_settled" });
  }
  if (!input.pullComplete) return false;
  return applyTransition(input.owner, { type: "pull_settled" });
}
