import { describe, expect, test } from "bun:test";
import {
  IDENTITY_MANAGER_RECOVERY_KEY_OPTIONS,
  type RecoveryKeyBackupOption,
  type RecoveryKeyDisclosure,
} from "./recoveryKeyDisclosure";
import {
  createInitialDisclosureState,
  hidesVisibleDisclosure,
  reconcileDisclosureState,
  transitionDisclosureState,
} from "./recoveryKeyDisclosureState";

function optionsMap(
  options: readonly RecoveryKeyBackupOption[],
): ReadonlyMap<RecoveryKeyDisclosure, RecoveryKeyBackupOption> {
  return new Map(options.map((option) => [option.action, option]));
}

describe("transitionDisclosureState", () => {
  test("handles reveal, qr, pending, cancel, feedback, and clearFeedback events", () => {
    let state = createInitialDisclosureState("fp-1");
    expect(state).toEqual({
      authorizedIdentity: "fp-1",
      lastFeedbackAction: null,
      pendingDisclosure: null,
      qrRevealed: false,
      revealed: false,
    });

    state = transitionDisclosureState(state, {
      disclosure: "copy",
      type: "setPending",
    });
    expect(state.pendingDisclosure).toBe("copy");

    state = transitionDisclosureState(state, { type: "cancel" });
    expect(state.pendingDisclosure).toBeNull();

    state = transitionDisclosureState(state, {
      disclosure: "reveal",
      type: "revealed",
    });
    state = transitionDisclosureState(state, {
      disclosure: "qr",
      type: "revealed",
    });
    expect(state.revealed).toBe(true);
    expect(state.qrRevealed).toBe(true);

    state = transitionDisclosureState(state, {
      disclosure: "copy",
      type: "feedback",
    });
    expect(state.lastFeedbackAction).toBe("copy");

    state = transitionDisclosureState(state, { type: "clearFeedback" });
    expect(state.lastFeedbackAction).toBeNull();
  });

  test("hide targets only the requested view and clears feedback only when hiding something visible", () => {
    const base = {
      ...createInitialDisclosureState("fp-1"),
      lastFeedbackAction: "reveal" as const,
      pendingDisclosure: "copy" as const,
      qrRevealed: true,
      revealed: true,
    };

    expect(hidesVisibleDisclosure(base, "reveal")).toBe(true);
    expect(hidesVisibleDisclosure(base, "qr")).toBe(true);
    expect(hidesVisibleDisclosure(base, "all")).toBe(true);

    const hidPassphrase = transitionDisclosureState(base, {
      shown: "reveal",
      type: "hide",
    });
    expect(hidPassphrase.revealed).toBe(false);
    expect(hidPassphrase.qrRevealed).toBe(true);
    expect(hidPassphrase.pendingDisclosure).toBe("copy");
    expect(hidPassphrase.lastFeedbackAction).toBeNull();

    // Hiding reveal again when already hidden preserves feedback from another action.
    const withCopyFeedback = {
      ...hidPassphrase,
      lastFeedbackAction: "copy" as const,
    };
    expect(hidesVisibleDisclosure(withCopyFeedback, "reveal")).toBe(false);
    expect(
      transitionDisclosureState(withCopyFeedback, {
        shown: "reveal",
        type: "hide",
      }).lastFeedbackAction,
    ).toBe("copy");

    // privacyHide clears revealed views, pending dialog, and visible feedback.
    const hiddenByPrivacy = transitionDisclosureState(base, {
      type: "privacyHide",
    });
    expect(hiddenByPrivacy).toEqual(createInitialDisclosureState("fp-1"));
  });

  test("reconcile event resets on identity change and keeps state when nothing changed", () => {
    const allOptions = optionsMap(IDENTITY_MANAGER_RECOVERY_KEY_OPTIONS);
    const revealed = {
      ...createInitialDisclosureState("fp-1"),
      revealed: true,
    };

    const unchanged = transitionDisclosureState(revealed, {
      optionByAction: allOptions,
      seedPhrase: "seed-phrase",
      signingFingerprint: "fp-1",
      type: "reconcile",
    });
    expect(unchanged).toBe(revealed);

    const switched = transitionDisclosureState(revealed, {
      optionByAction: allOptions,
      seedPhrase: "seed-phrase",
      signingFingerprint: "fp-2",
      type: "reconcile",
    });
    expect(switched).toEqual(createInitialDisclosureState("fp-2"));
  });
});

describe("reconcileDisclosureState", () => {
  const allOptions = optionsMap(IDENTITY_MANAGER_RECOVERY_KEY_OPTIONS);

  test("returns null when identity, seed, and options remain valid", () => {
    const closed = createInitialDisclosureState("fp-1");
    expect(
      reconcileDisclosureState(closed, "fp-1", null, allOptions),
    ).toBeNull();

    const open = {
      ...closed,
      lastFeedbackAction: "copy" as const,
      pendingDisclosure: "download" as const,
      qrRevealed: true,
      revealed: true,
    };
    expect(
      reconcileDisclosureState(open, "fp-1", "seed-phrase", allOptions),
    ).toBeNull();
  });

  test("resets everything and clears feedback on identity change or lost seed while open", () => {
    const open = {
      ...createInitialDisclosureState("fp-1"),
      lastFeedbackAction: "reveal" as const,
      pendingDisclosure: "copy" as const,
      qrRevealed: true,
      revealed: true,
    };

    expect(
      reconcileDisclosureState(open, "fp-2", "seed-phrase", allOptions),
    ).toEqual({
      clearFeedback: true,
      next: createInitialDisclosureState("fp-2"),
    });

    expect(reconcileDisclosureState(open, "fp-1", null, allOptions)).toEqual({
      clearFeedback: true,
      next: createInitialDisclosureState("fp-1"),
    });
  });

  test("clears a pending dialog when its option is removed or flips to unconfirmed without clearing unrelated feedback", () => {
    const state = {
      ...createInitialDisclosureState("fp-1"),
      lastFeedbackAction: "reveal" as const,
      pendingDisclosure: "copy" as const,
      revealed: true,
    };

    // Confirmation flips to false for copy while reveal stays configured.
    const unconfirmedCopy = optionsMap([
      { action: "reveal", requireConfirmation: false },
      { action: "copy", requireConfirmation: false },
    ]);
    expect(
      reconcileDisclosureState(state, "fp-1", "seed-phrase", unconfirmedCopy),
    ).toEqual({
      clearFeedback: false,
      next: {
        ...state,
        pendingDisclosure: null,
      },
    });

    // Pending option removed completely while reveal stays configured.
    const revealOnly = optionsMap([
      { action: "reveal", requireConfirmation: false },
    ]);
    expect(
      reconcileDisclosureState(state, "fp-1", "seed-phrase", revealOnly),
    ).toEqual({
      clearFeedback: false,
      next: {
        ...state,
        pendingDisclosure: null,
      },
    });
  });

  test("hides removed reveal/qr views and clears feedback when a feedback action is removed", () => {
    const state = {
      ...createInitialDisclosureState("fp-1"),
      lastFeedbackAction: "copy" as const,
      qrRevealed: true,
      revealed: true,
    };

    // Removing copy clears feedback even while reveal and qr stay visible.
    const withoutCopy = optionsMap([
      { action: "reveal", requireConfirmation: false },
      { action: "qr", requireConfirmation: false },
    ]);
    expect(
      reconcileDisclosureState(state, "fp-1", "seed-phrase", withoutCopy),
    ).toEqual({
      clearFeedback: true,
      next: {
        ...state,
        lastFeedbackAction: null,
      },
    });

    // Removing qr hides qr and clears feedback while keeping reveal open.
    const withoutQr = optionsMap([
      { action: "reveal", requireConfirmation: false },
      { action: "copy", requireConfirmation: false },
    ]);
    expect(
      reconcileDisclosureState(state, "fp-1", "seed-phrase", withoutQr),
    ).toEqual({
      clearFeedback: true,
      next: {
        ...state,
        lastFeedbackAction: null,
        qrRevealed: false,
      },
    });
  });
});
