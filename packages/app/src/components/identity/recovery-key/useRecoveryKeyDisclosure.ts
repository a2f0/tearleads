import { useLayoutEffect, useMemo, useReducer, useRef } from "react";
import type { PasswordKeychain } from "../../../host/PasswordKeychain";
import {
  identityKeychainEntry,
  KEYCHAIN_SAVE_STATUS,
  usePasswordKeychain,
} from "../../../identity/identityKeychain";
import {
  discardRecoveryKeyPrint,
  printRecoveryKey,
} from "../../../identity/recoveryKeyPrint";
import {
  createSeedPhraseFileName,
  downloadSeedPhraseFile,
} from "../../../identity/seedPhraseBackup";
import { useRecoveryKeyPrivacy } from "../../../identity/useRecoveryKeyPrivacy";
import { useFileSaver } from "../../../providers/file-saver/FileSaverProvider";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { useLog } from "../../../providers/logging/LogProvider";
import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";
import {
  IDENTITY_MANAGER_RECOVERY_KEY_OPTIONS,
  normalizeRecoveryKeyBackupOptions,
  RECOVERY_KEY_DISCLOSURES,
  type RecoveryKeyBackupOption,
  type RecoveryKeyDisclosure,
} from "./recoveryKeyDisclosure";
import {
  createInitialDisclosureState,
  type RecoveryKeyDisclosureEvent,
  reconcileDisclosureState,
  transitionDisclosureState,
} from "./recoveryKeyDisclosureState";

/** Where a recovery-key action reports its outcome: one status, one error. */
export interface RecoveryKeyFeedback {
  readonly setError: (message: string | null) => void;
  readonly setStatus: (message: string | null) => void;
}

async function copyRecoveryKey(recoveryKey: string) {
  if (typeof navigator === "undefined" || !navigator.clipboard) {
    throw new Error("The clipboard is unavailable on this device.");
  }

  await navigator.clipboard.writeText(recoveryKey);
}

/** Offers the key to the password manager; returns the status to show. */
async function saveRecoveryKeyToKeychain(
  keychain: PasswordKeychain | null,
  signingFingerprint: string | null,
  recoveryKey: string,
) {
  if (!keychain) {
    throw new Error("This device has no password manager to save to.");
  }
  // The entry is named after the identity, so there must be one.
  if (!signingFingerprint) {
    throw new Error("No identity is loaded to save a recovery key for.");
  }
  const outcome = await keychain.save(
    identityKeychainEntry(signingFingerprint, recoveryKey),
  );
  return KEYCHAIN_SAVE_STATUS[outcome];
}

/**
 * Sends the key off the screen: to the clipboard, a file, the printer, or the
 * password manager. The export resolves to the status to show, which a
 * password manager sets from what it reports.
 */
function useRecoveryKeyExport() {
  const fileSaver = useFileSaver();
  const keychain = usePasswordKeychain();
  return async (
    kind: Exclude<RecoveryKeyDisclosure, "reveal" | "qr">,
    seedPhrase: string,
    signingFingerprint: string | null,
  ): Promise<string> => {
    switch (kind) {
      case "copy":
        await copyRecoveryKey(seedPhrase);
        break;
      case "download":
        await downloadSeedPhraseFile(fileSaver, {
          fileName: createSeedPhraseFileName({ signingFingerprint }),
          seedPhrase,
        });
        break;
      case "keychain":
        return saveRecoveryKeyToKeychain(
          keychain,
          signingFingerprint,
          seedPhrase,
        );
      case "print":
        // Synchronous, so the print dialog opens inside the confirming click.
        printRecoveryKey({ seedPhrase, signingFingerprint });
        break;
      default:
        return kind satisfies never;
    }
    return RECOVERY_KEY_DISCLOSURES[kind].successStatus;
  };
}

type RecoveryKeyExporter = ReturnType<typeof useRecoveryKeyExport>;

function indexBackupOptions(options: readonly RecoveryKeyBackupOption[]) {
  const configuredOptions = normalizeRecoveryKeyBackupOptions(options);
  return {
    actions: configuredOptions.map((option) => option.action),
    optionByAction: new Map<RecoveryKeyDisclosure, RecoveryKeyBackupOption>(
      configuredOptions.map((option) => [option.action, option]),
    ),
  };
}

async function performDisclosure(params: {
  readonly disclosure: RecoveryKeyDisclosure;
  readonly dispatch: (event: RecoveryKeyDisclosureEvent) => void;
  readonly exportRecoveryKey: RecoveryKeyExporter;
  readonly feedback: RecoveryKeyFeedback;
  readonly log: (message: string) => void;
  readonly logError: (message: string, error: unknown) => void;
  readonly reportIfCurrent: (
    requestedFor: string | null,
    disclosure: RecoveryKeyDisclosure,
    startedEpoch: number,
    report: () => void,
  ) => void;
  readonly seedPhrase: string | null;
  readonly signingFingerprint: string | null;
  readonly startedEpoch: number;
}) {
  const {
    disclosure,
    dispatch,
    exportRecoveryKey,
    feedback,
    log,
    logError,
    reportIfCurrent,
    seedPhrase,
    signingFingerprint,
    startedEpoch,
  } = params;
  const disclosureCopy = RECOVERY_KEY_DISCLOSURES[disclosure];
  let successStatus = disclosureCopy.successStatus;
  const requestedFor = signingFingerprint;
  dispatch({ type: "clearFeedback" });
  feedback.setError(null);
  feedback.setStatus(null);
  try {
    if (!seedPhrase) {
      throw new Error("No recovery key is available for this identity.");
    }

    if (disclosure === "qr" || disclosure === "reveal") {
      // Reveal has no await ahead of it, so it cannot land on a swapped
      // identity the way an export can.
      dispatch({ disclosure, type: "revealed" });
    } else {
      successStatus = await exportRecoveryKey(
        disclosure,
        seedPhrase,
        signingFingerprint,
      );
    }
    log(disclosureCopy.successLog ?? successStatus);
    reportIfCurrent(requestedFor, disclosure, startedEpoch, () =>
      feedback.setStatus(successStatus),
    );
  } catch (operationError: unknown) {
    logError(disclosureCopy.failureLog, operationError);
    reportIfCurrent(requestedFor, disclosure, startedEpoch, () =>
      feedback.setError(unknownErrorMessage(operationError)),
    );
  }
}

/**
 * Tracks the live identity, active state, and per-action revocation epoch so
 * in-flight async exports never report feedback after the identity switches or
 * their own action is removed from the configured options.
 */
function useDisclosureCompletionGuard(
  active: boolean,
  signingFingerprint: string | null,
  optionByAction: ReadonlyMap<RecoveryKeyDisclosure, RecoveryKeyBackupOption>,
  dispatch: (event: RecoveryKeyDisclosureEvent) => void,
) {
  const currentIdentityRef = useRef(signingFingerprint);
  const activeRef = useRef(active);
  const optionByActionRef = useRef(optionByAction);
  const revokedEpochByActionRef = useRef(
    new Map<RecoveryKeyDisclosure, number>(),
  );
  useLayoutEffect(() => {
    activeRef.current = active;
  }, [active]);
  useLayoutEffect(() => {
    for (const previousAction of optionByActionRef.current.keys()) {
      if (!optionByAction.has(previousAction)) {
        const current =
          revokedEpochByActionRef.current.get(previousAction) ?? 0;
        revokedEpochByActionRef.current.set(previousAction, current + 1);
      }
    }
    optionByActionRef.current = optionByAction;
  }, [optionByAction]);
  // A sheet still waiting on its print dialog holds this identity's key, so it
  // goes when the identity changes or the section unmounts.
  useLayoutEffect(() => discardRecoveryKeyPrint, [signingFingerprint]);

  const epochFor = (disclosure: RecoveryKeyDisclosure) =>
    revokedEpochByActionRef.current.get(disclosure) ?? 0;

  return {
    currentEpoch: epochFor,
    markIdentity: (identity: string | null) => {
      currentIdentityRef.current = identity;
    },
    reportIfCurrent: (
      requestedFor: string | null,
      disclosure: RecoveryKeyDisclosure,
      startedEpoch: number,
      report: () => void,
    ) => {
      if (
        activeRef.current &&
        currentIdentityRef.current === requestedFor &&
        optionByActionRef.current.has(disclosure) &&
        epochFor(disclosure) === startedEpoch
      ) {
        dispatch({ disclosure, type: "feedback" });
        report();
      }
    },
  };
}

export function useRecoveryKeyDisclosure(
  feedback: RecoveryKeyFeedback,
  active: boolean,
  options: readonly RecoveryKeyBackupOption[] = IDENTITY_MANAGER_RECOVERY_KEY_OPTIONS,
) {
  const { seedPhrase, signingFingerprint } = useIdentity();
  const exportRecoveryKey = useRecoveryKeyExport();
  const { log, logError } = useLog();
  const { actions, optionByAction } = useMemo(
    () => indexBackupOptions(options),
    [options],
  );
  const [state, dispatch] = useReducer(
    transitionDisclosureState,
    signingFingerprint,
    createInitialDisclosureState,
  );
  const completionGuard = useDisclosureCompletionGuard(
    active,
    signingFingerprint,
    optionByAction,
    dispatch,
  );

  const reconciled = reconcileDisclosureState(
    state,
    signingFingerprint,
    seedPhrase,
    optionByAction,
  );
  if (reconciled) {
    completionGuard.markIdentity(signingFingerprint);
    dispatch({ next: reconciled.next, type: "replace" });
    if (active && reconciled.clearError) feedback.setError(null);
    if (active && reconciled.clearStatus) feedback.setStatus(null);
  }

  /** Hides the passphrase, the QR code, or (by default) both. */
  const hide = (shown: "reveal" | "qr" | "all" = "all") => {
    const hidesKey = shown !== "qr";
    const hidesQr = shown !== "reveal";
    if (shown === "all") discardRecoveryKeyPrint();
    dispatch({ shown, type: "hide" });
    // The status line reports the last disclosure, so it must not keep
    // claiming a key that is back off screen.
    if ((hidesKey && state.revealed) || (hidesQr && state.qrRevealed)) {
      feedback.setStatus(null);
    }
  };
  useRecoveryKeyPrivacy(() => {
    discardRecoveryKeyPrint();
    dispatch({ type: "privacyHide" });
    if (state.revealed || state.qrRevealed) feedback.setStatus(null);
  });

  const runDisclosure = (disclosure: RecoveryKeyDisclosure) => {
    void performDisclosure({
      disclosure,
      dispatch,
      exportRecoveryKey,
      feedback,
      log,
      logError,
      reportIfCurrent: completionGuard.reportIfCurrent,
      seedPhrase,
      signingFingerprint,
      startedEpoch: completionGuard.currentEpoch(disclosure),
    });
  };

  return {
    actions,
    cancelDisclosure: () => dispatch({ type: "cancel" }),
    confirmDisclosure: () => {
      const acknowledged = state.pendingDisclosure;
      dispatch({ type: "cancel" });
      if (acknowledged && optionByAction.has(acknowledged)) {
        runDisclosure(acknowledged);
      }
    },
    hide,
    pendingDisclosure: state.pendingDisclosure,
    qrRevealed: state.qrRevealed,
    requestDisclosure: (disclosure: RecoveryKeyDisclosure) => {
      const option = optionByAction.get(disclosure);
      if (!option) return;
      if (option.requireConfirmation) {
        dispatch({ disclosure, type: "setPending" });
        return;
      }
      dispatch({ type: "cancel" });
      runDisclosure(disclosure);
    },
    revealed: state.revealed,
  };
}

export type RecoveryKeyDisclosureState = ReturnType<
  typeof useRecoveryKeyDisclosure
>;
