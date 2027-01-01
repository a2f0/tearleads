import { describe, expect, test } from "bun:test";
import {
  AUTO_PROVISIONING_IDLE,
  type AutoProvisioningStep,
} from "./autoProvisioningStatus";
import {
  INITIAL_REGISTRATION_RUN,
  type RegistrationRun,
  type RegistrationRunState,
  registrationStepFor,
  transitionRegistrationRun,
} from "./registrationRunMachine";

const identityA = {};
const identityB = {};
const failed = { message: "refused", status: "failed" } as const;

const run: RegistrationRun = { fingerprint: "a", identity: identityA };

function start(
  run: RegistrationRun,
  state: RegistrationRunState = INITIAL_REGISTRATION_RUN,
): RegistrationRunState {
  return transitionRegistrationRun(state, { run, type: "started" });
}

/** The run above, settled with `step` while `identity` is the current one. */
function settle(
  step: AutoProvisioningStep,
  identity: object = identityA,
): RegistrationRunState {
  return transitionRegistrationRun(start(run), {
    identity,
    run,
    step,
    type: "settled",
  });
}

describe("transitionRegistrationRun", () => {
  test("holds one run at a time, shown only for its own identity", () => {
    const running = start(run);

    expect(start({ ...run }, running)).toBe(running);
    expect(registrationStepFor(running, "a", identityA)).toEqual({
      status: "running",
    });
    expect(registrationStepFor(running, "b", identityB)).toEqual({
      status: "idle",
    });
  });

  test("a run for an unchanged identity reports its result and re-arms nothing", () => {
    const settled = settle(failed);

    expect(settled).toMatchObject({ rearm: 0, status: "idle" });
    expect(registrationStepFor(settled, "a", identityA)).toEqual(failed);
    expect(registrationStepFor(settled, "b", identityB)).toEqual({
      status: "idle",
    });
  });

  test("a failed run refuses a repeated start for the same identity snapshot", () => {
    const settled = settle(failed);

    // A stale effect rendered while running sees the failed ref state on start
    // and must not kick off a second attempt or clobber the failed outcome.
    const retried = start({ ...run }, settled);

    expect(retried).toBe(settled);
    expect(registrationStepFor(retried, "a", identityA)).toEqual(failed);
  });

  test("a failed run still allows a start after switching to another or reloaded identity snapshot", () => {
    const settled = settle(failed);
    const reloadedIdentityA = {};

    expect(registrationStepFor(settled, "a", reloadedIdentityA)).toEqual({
      status: "idle",
    });
    const restarted = start({ ...run, identity: reloadedIdentityA }, settled);
    expect(restarted.status).toBe("running");
    expect(registrationStepFor(restarted, "a", reloadedIdentityA)).toEqual({
      status: "running",
    });

    const otherStarted = start(
      { fingerprint: "b", identity: identityB },
      settled,
    );
    expect(otherStarted.status).toBe("running");
    expect(registrationStepFor(otherStarted, "b", identityB)).toEqual({
      status: "running",
    });
  });

  test("an idle settle still allows a later start for the same identity", () => {
    const nextRun = { ...run };
    const restarted = start(nextRun, settle(AUTO_PROVISIONING_IDLE));

    expect(restarted).toEqual({ rearm: 0, run: nextRun, status: "running" });
  });

  test("a run whose identity changed reports nothing and re-arms", () => {
    const newerIdentityA = {};
    // Switched away and back: the same fingerprint, a newer identity snapshot.
    const settled = settle(failed, newerIdentityA);

    expect(settled).toMatchObject({ rearm: 1, status: "idle" });
    expect(registrationStepFor(settled, "a", newerIdentityA)).toEqual({
      status: "idle",
    });
  });

  test("a settle for a run no longer outstanding is ignored", () => {
    const running = start(run);

    expect(
      transitionRegistrationRun(running, {
        identity: identityA,
        run: { ...run },
        step: failed,
        type: "settled",
      }),
    ).toBe(running);
  });
});
