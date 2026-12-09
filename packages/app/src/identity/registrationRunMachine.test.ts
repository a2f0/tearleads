import { describe, expect, test } from "bun:test";
import { AUTO_PROVISIONING_IDLE } from "./autoProvisioningStatus";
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

function started(run: RegistrationRun): RegistrationRunState {
  return transitionRegistrationRun(INITIAL_REGISTRATION_RUN, {
    run,
    type: "started",
  });
}

describe("transitionRegistrationRun", () => {
  test("holds one run at a time, shown only for its own identity", () => {
    const run = { fingerprint: "a", identity: identityA };
    const running = started(run);
    const again = transitionRegistrationRun(running, {
      run: { fingerprint: "a", identity: identityA },
      type: "started",
    });

    expect(again).toBe(running);
    expect(registrationStepFor(running, "a", identityA)).toEqual({
      status: "running",
    });
    expect(registrationStepFor(running, "b", identityB)).toEqual({
      status: "idle",
    });
  });

  test("a run for an unchanged identity reports its result and re-arms nothing", () => {
    const run = { fingerprint: "a", identity: identityA };
    const settled = transitionRegistrationRun(started(run), {
      identity: identityA,
      run,
      step: failed,
      type: "settled",
    });

    expect(settled).toMatchObject({ rearm: 0, status: "idle" });
    expect(registrationStepFor(settled, "a", identityA)).toEqual(failed);
    expect(registrationStepFor(settled, "b", identityB)).toEqual({
      status: "idle",
    });
  });

  test("a failed run refuses a repeated start for the same identity snapshot", () => {
    const run = { fingerprint: "a", identity: identityA };
    const settled = transitionRegistrationRun(started(run), {
      identity: identityA,
      run,
      step: failed,
      type: "settled",
    });

    // A stale effect rendered while running sees the failed ref state on start
    // and must not kick off a second attempt or clobber the failed outcome.
    const retried = transitionRegistrationRun(settled, {
      run: { fingerprint: "a", identity: identityA },
      type: "started",
    });

    expect(retried).toBe(settled);
    expect(registrationStepFor(retried, "a", identityA)).toEqual(failed);
  });

  test("a failed run still allows a start after switching to another or reloaded identity snapshot", () => {
    const run = { fingerprint: "a", identity: identityA };
    const settled = transitionRegistrationRun(started(run), {
      identity: identityA,
      run,
      step: failed,
      type: "settled",
    });
    const reloadedIdentityA = {};

    expect(registrationStepFor(settled, "a", reloadedIdentityA)).toEqual({
      status: "idle",
    });
    const restarted = transitionRegistrationRun(settled, {
      run: { fingerprint: "a", identity: reloadedIdentityA },
      type: "started",
    });
    expect(restarted.status).toBe("running");
    expect(registrationStepFor(restarted, "a", reloadedIdentityA)).toEqual({
      status: "running",
    });

    const otherStarted = transitionRegistrationRun(settled, {
      run: { fingerprint: "b", identity: identityB },
      type: "started",
    });
    expect(otherStarted.status).toBe("running");
    expect(registrationStepFor(otherStarted, "b", identityB)).toEqual({
      status: "running",
    });
  });

  test("an idle settle still allows a later start for the same identity", () => {
    const run = { fingerprint: "a", identity: identityA };
    const settled = transitionRegistrationRun(started(run), {
      identity: identityA,
      run,
      step: AUTO_PROVISIONING_IDLE,
      type: "settled",
    });

    const nextRun = { fingerprint: "a", identity: identityA };
    const restarted = transitionRegistrationRun(settled, {
      run: nextRun,
      type: "started",
    });

    expect(restarted).toEqual({ rearm: 0, run: nextRun, status: "running" });
  });

  test("a run whose identity changed reports nothing and re-arms", () => {
    const run = { fingerprint: "a", identity: identityA };
    const newerIdentityA = {};
    // Switched away and back: the same fingerprint, a newer identity snapshot.
    const settled = transitionRegistrationRun(started(run), {
      identity: newerIdentityA,
      run,
      step: failed,
      type: "settled",
    });

    expect(settled).toMatchObject({ rearm: 1, status: "idle" });
    expect(registrationStepFor(settled, "a", newerIdentityA)).toEqual({
      status: "idle",
    });
  });

  test("a settle for a run no longer outstanding is ignored", () => {
    const running = started({ fingerprint: "a", identity: identityA });

    expect(
      transitionRegistrationRun(running, {
        identity: identityA,
        run: { fingerprint: "a", identity: identityA },
        step: failed,
        type: "settled",
      }),
    ).toBe(running);
  });
});
