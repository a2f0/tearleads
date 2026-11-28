import type {
  RecoveryKeyBackupOption,
  RecoveryKeyDisclosure,
} from "./recoveryKeyDisclosure";

interface RecoveryKeyDisclosureStateValue {
  readonly authorizedIdentity: string | null;
  readonly lastFeedbackAction: RecoveryKeyDisclosure | null;
  readonly pendingDisclosure: RecoveryKeyDisclosure | null;
  readonly qrRevealed: boolean;
  readonly revealed: boolean;
}

export type RecoveryKeyDisclosureEvent =
  | { readonly type: "cancel" }
  | { readonly type: "clearFeedback" }
  | {
      readonly disclosure: RecoveryKeyDisclosure;
      readonly type: "feedback";
    }
  | {
      readonly shown: "reveal" | "qr" | "all";
      readonly type: "hide";
    }
  | { readonly type: "privacyHide" }
  | {
      readonly optionByAction: ReadonlyMap<
        RecoveryKeyDisclosure,
        RecoveryKeyBackupOption
      >;
      readonly seedPhrase: string | null;
      readonly signingFingerprint: string | null;
      readonly type: "reconcile";
    }
  | {
      readonly disclosure: "reveal" | "qr";
      readonly type: "revealed";
    }
  | {
      readonly disclosure: RecoveryKeyDisclosure | null;
      readonly type: "setPending";
    };

export function createInitialDisclosureState(
  signingFingerprint: string | null,
): RecoveryKeyDisclosureStateValue {
  return {
    authorizedIdentity: signingFingerprint,
    lastFeedbackAction: null,
    pendingDisclosure: null,
    qrRevealed: false,
    revealed: false,
  };
}

/** Whether hiding `shown` conceals a currently visible passphrase or QR code. */
export function hidesVisibleDisclosure(
  state: RecoveryKeyDisclosureStateValue,
  shown: "reveal" | "qr" | "all",
): boolean {
  const hidesKey = shown !== "qr";
  const hidesQr = shown !== "reveal";
  return (hidesKey && state.revealed) || (hidesQr && state.qrRevealed);
}

function reconcileOptions(
  state: RecoveryKeyDisclosureStateValue,
  optionByAction: ReadonlyMap<RecoveryKeyDisclosure, RecoveryKeyBackupOption>,
) {
  const pendingOption = state.pendingDisclosure
    ? optionByAction.get(state.pendingDisclosure)
    : undefined;
  const clearsPending =
    state.pendingDisclosure !== null && !pendingOption?.requireConfirmation;
  const hidesReveal = state.revealed && !optionByAction.has("reveal");
  const hidesQr = state.qrRevealed && !optionByAction.has("qr");
  const clearsFeedback =
    state.lastFeedbackAction !== null &&
    !optionByAction.has(state.lastFeedbackAction);
  if (!clearsPending && !hidesReveal && !hidesQr && !clearsFeedback) {
    return null;
  }
  const clearFeedback = hidesReveal || hidesQr || clearsFeedback;
  return {
    clearFeedback,
    next: {
      authorizedIdentity: state.authorizedIdentity,
      lastFeedbackAction: clearFeedback ? null : state.lastFeedbackAction,
      pendingDisclosure: clearsPending ? null : state.pendingDisclosure,
      qrRevealed: hidesQr ? false : state.qrRevealed,
      revealed: hidesReveal ? false : state.revealed,
    },
  };
}

export function reconcileDisclosureState(
  state: RecoveryKeyDisclosureStateValue,
  signingFingerprint: string | null,
  seedPhrase: string | null,
  optionByAction: ReadonlyMap<RecoveryKeyDisclosure, RecoveryKeyBackupOption>,
): {
  readonly clearFeedback: boolean;
  readonly next: RecoveryKeyDisclosureStateValue;
} | null {
  const identityChanged = state.authorizedIdentity !== signingFingerprint;
  const missingSeedWhileOpen =
    !seedPhrase &&
    (state.revealed || state.qrRevealed || state.pendingDisclosure !== null);
  if (identityChanged || missingSeedWhileOpen) {
    // Switching identities swaps the key underneath a mounted section, so every
    // acknowledgement it earned is spent. Discarding during render revokes it
    // in the same commit, before the incoming phrase could reach the screen;
    // discarding on *any* change stops an A → B → A round trip from silently
    // re-granting A's reveal.
    return {
      clearFeedback: true,
      next: createInitialDisclosureState(signingFingerprint),
    };
  }
  return reconcileOptions(state, optionByAction);
}

export function transitionDisclosureState(
  state: RecoveryKeyDisclosureStateValue,
  event: RecoveryKeyDisclosureEvent,
): RecoveryKeyDisclosureStateValue {
  switch (event.type) {
    case "cancel":
      return { ...state, pendingDisclosure: null };
    case "clearFeedback":
      return { ...state, lastFeedbackAction: null };
    case "feedback":
      return { ...state, lastFeedbackAction: event.disclosure };
    case "hide": {
      const hidesKey = event.shown !== "qr";
      const hidesQr = event.shown !== "reveal";
      const clearedVisible = hidesVisibleDisclosure(state, event.shown);
      return {
        ...state,
        lastFeedbackAction: clearedVisible ? null : state.lastFeedbackAction,
        qrRevealed: hidesQr ? false : state.qrRevealed,
        revealed: hidesKey ? false : state.revealed,
      };
    }
    case "privacyHide":
      return {
        ...state,
        lastFeedbackAction: hidesVisibleDisclosure(state, "all")
          ? null
          : state.lastFeedbackAction,
        pendingDisclosure: null,
        qrRevealed: false,
        revealed: false,
      };
    case "reconcile":
      return (
        reconcileDisclosureState(
          state,
          event.signingFingerprint,
          event.seedPhrase,
          event.optionByAction,
        )?.next ?? state
      );
    case "revealed":
      return event.disclosure === "qr"
        ? { ...state, qrRevealed: true }
        : { ...state, revealed: true };
    case "setPending":
      return { ...state, pendingDisclosure: event.disclosure };
    default:
      return event satisfies never;
  }
}
