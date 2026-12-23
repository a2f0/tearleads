import { expect, test } from "bun:test";
import {
  INITIAL_RECOVERY_CODES_STATE,
  type RecoveryCodesEvent,
  type RecoveryCodesState,
  transitionRecoveryCodes,
} from "./recoveryCodesMachine";

const issued = (change: number, code: string): RecoveryCodesEvent => ({
  change,
  fingerprint: "a",
  recoveryCodes: [code],
  type: "issued",
});

function run(
  events: readonly RecoveryCodesEvent[],
  from: RecoveryCodesState = INITIAL_RECOVERY_CODES_STATE,
): RecoveryCodesState {
  return events.reduce(transitionRecoveryCodes, from);
}

const UNSAVED = run([issued(2, "two")]);

test("issued codes wait until they are saved", () => {
  expect(UNSAVED).toEqual({
    change: 2,
    fingerprint: "a",
    recoveryCodes: ["two"],
    status: "unsaved",
  });
  expect(run([{ change: 2, type: "saved" }], UNSAVED)).toEqual({
    change: 2,
    status: "none",
  });
});

test("saving older codes keeps the ones that replaced them", () => {
  const replaced = run([issued(3, "three")], UNSAVED);
  expect(run([{ change: 2, type: "saved" }], replaced)).toBe(replaced);
});

test("only a newer change replaces or voids codes", () => {
  expect(run([issued(1, "one")], UNSAVED)).toBe(UNSAVED);
  expect(run([{ change: 1, type: "voided" }], UNSAVED)).toBe(UNSAVED);

  const voided = run([{ change: 3, type: "voided" }], UNSAVED);
  expect(voided).toEqual({ change: 3, status: "none" });
  expect(run([issued(2, "two")], voided)).toBe(voided);
  // Saved codes do not come back either.
  const saved = run([{ change: 2, type: "saved" }], UNSAVED);
  expect(run([issued(1, "one")], saved)).toBe(saved);
});

test("codes leave with their identity", () => {
  for (const fingerprint of ["b", null]) {
    expect(run([{ fingerprint, type: "identity-changed" }], UNSAVED)).toEqual({
      change: 2,
      status: "none",
    });
  }
  // The identity also publishes changes that keep it, such as its keys.
  expect(run([{ fingerprint: "a", type: "identity-changed" }], UNSAVED)).toBe(
    UNSAVED,
  );
  const none = INITIAL_RECOVERY_CODES_STATE;
  expect(run([{ fingerprint: "b", type: "identity-changed" }], none)).toBe(
    none,
  );
});
