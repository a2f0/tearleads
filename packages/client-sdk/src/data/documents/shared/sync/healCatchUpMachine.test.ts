import { describe, expect, test } from "bun:test";
import {
  type HealCatchUpEvent,
  type HealCatchUpState,
  INITIAL_HEAL_CATCH_UP_STATE,
  shouldPullBeforeHeal,
  transitionHealCatchUp,
} from "./healCatchUpMachine";

function run(
  events: readonly HealCatchUpEvent["type"][],
  from: HealCatchUpState = INITIAL_HEAL_CATCH_UP_STATE,
) {
  return events.reduce(
    (previous, type) => transitionHealCatchUp(previous.state, { type }),
    { requestSync: false, state: from },
  );
}

describe("healCatchUpMachine", () => {
  test("a refused heal pulls once, then sends the writes again", () => {
    const refused = run(["heal_refused"]);
    expect(refused).toEqual({
      requestSync: true,
      state: { status: "pull_needed" },
    });
    expect(shouldPullBeforeHeal(refused.state)).toBe(true);

    const pulled = run(["pull_settled"], refused.state);
    expect(pulled).toEqual({
      requestSync: true,
      state: { status: "caught_up" },
    });
    expect(shouldPullBeforeHeal(pulled.state)).toBe(false);

    expect(run(["write_pass_settled"], pulled.state)).toEqual({
      requestSync: false,
      state: INITIAL_HEAL_CATCH_UP_STATE,
    });
  });

  test("a heal refused straight after the pull is terminal and does not re-arm", () => {
    const refusedAgain = run(["heal_refused", "pull_settled", "heal_refused"]);
    expect(refusedAgain).toEqual({
      requestSync: false,
      state: { status: "pull_needed" },
    });

    // The next trigger pulls again before it heals, and a refusal after that
    // pull still schedules nothing: two requests a trigger, never a loop.
    const nextTrigger = run(["pull_settled"], refusedAgain.state);
    expect(nextTrigger).toEqual({
      requestSync: true,
      state: { status: "caught_up" },
    });
    expect(run(["heal_refused"], nextTrigger.state).requestSync).toBe(false);
  });

  test("a refusal while a pull is already owed schedules nothing more", () => {
    expect(run(["heal_refused", "heal_refused"])).toEqual({
      requestSync: false,
      state: { status: "pull_needed" },
    });
  });

  test("a pull settles nothing unless one is owed", () => {
    expect(run(["pull_settled"])).toEqual({
      requestSync: false,
      state: INITIAL_HEAL_CATCH_UP_STATE,
    });
    const caughtUp = run(["heal_refused", "pull_settled"]);
    expect(run(["pull_settled"], caughtUp.state)).toEqual({
      requestSync: false,
      state: caughtUp.state,
    });
  });

  test("a reset or a settled write pass returns to current from any state", () => {
    for (const from of [
      run(["heal_refused"]).state,
      run(["heal_refused", "pull_settled"]).state,
    ]) {
      expect(run(["reset"], from).state).toEqual(INITIAL_HEAL_CATCH_UP_STATE);
      expect(run(["write_pass_settled"], from).state).toEqual(
        INITIAL_HEAL_CATCH_UP_STATE,
      );
    }
  });
});
