import {
  type Dispatch,
  type SetStateAction,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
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

interface DisclosureState {
  readonly authorizedIdentity: string | null;
  readonly pendingDisclosure: RecoveryKeyDisclosure | null;
  readonly qrRevealed: boolean;
  readonly revealed: boolean;
}

function indexBackupOptions(options: readonly RecoveryKeyBackupOption[]) {
  const configuredOptions = normalizeRecoveryKeyBackupOptions(options);
  return {
    actions: configuredOptions.map((option) => option.action),
    optionByAction: new Map<RecoveryKeyDisclosure, RecoveryKeyBackupOption>(
      configuredOptions.map((option) => [option.action, option]),
    ),
  };
}

function reconcileDisclosureState(
  state: DisclosureState,
  signingFingerprint: string | null,
  seedPhrase: string | null,
  optionByAction: ReadonlyMap<RecoveryKeyDisclosure, RecoveryKeyBackupOption>,
): {
  readonly clearError: boolean;
  readonly clearStatus: boolean;
  readonly next: DisclosureState;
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
      clearError: true,
      clearStatus: true,
      next: {
        authorizedIdentity: signingFingerprint,
        pendingDisclosure: null,
        qrRevealed: false,
        revealed: false,
      },
    };
  }
  const pendingOption = state.pendingDisclosure
    ? optionByAction.get(state.pendingDisclosure)
    : undefined;
  const clearsPending =
    state.pendingDisclosure !== null && !pendingOption?.requireConfirmation;
  const hidesReveal = state.revealed && !optionByAction.has("reveal");
  const hidesQr = state.qrRevealed && !optionByAction.has("qr");
  if (!clearsPending && !hidesReveal && !hidesQr) return null;
  return {
    clearError: false,
    clearStatus: hidesReveal || hidesQr,
    next: {
      authorizedIdentity: state.authorizedIdentity,
      pendingDisclosure: clearsPending ? null : state.pendingDisclosure,
      qrRevealed: hidesQr ? false : state.qrRevealed,
      revealed: hidesReveal ? false : state.revealed,
    },
  };
}

async function performDisclosure(params: {
  readonly disclosure: RecoveryKeyDisclosure;
  readonly exportRecoveryKey: RecoveryKeyExporter;
  readonly feedback: RecoveryKeyFeedback;
  readonly log: (message: string) => void;
  readonly logError: (message: string, error: unknown) => void;
  readonly reportIfCurrent: (
    requestedFor: string | null,
    report: () => void,
  ) => void;
  readonly seedPhrase: string | null;
  readonly setState: Dispatch<SetStateAction<DisclosureState>>;
  readonly signingFingerprint: string | null;
}) {
  const {
    disclosure,
    exportRecoveryKey,
    feedback,
    log,
    logError,
    reportIfCurrent,
    seedPhrase,
    setState,
    signingFingerprint,
  } = params;
  const disclosureCopy = RECOVERY_KEY_DISCLOSURES[disclosure];
  let successStatus = disclosureCopy.successStatus;
  const requestedFor = signingFingerprint;
  feedback.setError(null);
  feedback.setStatus(null);
  try {
    if (!seedPhrase) {
      throw new Error("No recovery key is available for this identity.");
    }

    if (disclosure === "qr") {
      setState((current) => ({ ...current, qrRevealed: true }));
    } else if (disclosure === "reveal") {
      // Reveal has no await ahead of it, so it cannot land on a swapped
      // identity the way an export can.
      setState((current) => ({ ...current, revealed: true }));
    } else {
      successStatus = await exportRecoveryKey(
        disclosure,
        seedPhrase,
        signingFingerprint,
      );
    }
    log(disclosureCopy.successLog ?? successStatus);
    reportIfCurrent(requestedFor, () => feedback.setStatus(successStatus));
  } catch (operationError: unknown) {
    logError(disclosureCopy.failureLog, operationError);
    reportIfCurrent(requestedFor, () =>
      feedback.setError(unknownErrorMessage(operationError)),
    );
  }
}

export function useRecoveryKeyDisclosure(
  feedback: RecoveryKeyFeedback,
  active: boolean,
  options: readonly RecoveryKeyBackupOption[] = IDENTITY_MANAGER_RECOVERY_KEY_OPTIONS,
) {
  const { seedPhrase, signingFingerprint } = useIdentity();
  const exportRecoveryKey = useRecoveryKeyExport();
  const { log, logError } = useLog();
  const { actions, optionByAction } = indexBackupOptions(options);
  const [state, setState] = useState<DisclosureState>(() => ({
    authorizedIdentity: signingFingerprint,
    pendingDisclosure: null,
    qrRevealed: false,
    revealed: false,
  }));
  // Read by in-flight disclosures on completion, which need the identity as it
  // is *then* rather than the one captured in their closure.
  const currentIdentityRef = useRef(signingFingerprint);
  const activeRef = useRef(active);
  useLayoutEffect(() => {
    activeRef.current = active;
  }, [active]);
  // A sheet still waiting on its print dialog holds this identity's key, so it
  // goes when the identity changes or the section unmounts.
  useLayoutEffect(() => discardRecoveryKeyPrint, [signingFingerprint]);

  const reconciled = reconcileDisclosureState(
    state,
    signingFingerprint,
    seedPhrase,
    optionByAction,
  );
  if (reconciled) {
    currentIdentityRef.current = signingFingerprint;
    setState(reconciled.next);
    if (active && reconciled.clearError) feedback.setError(null);
    if (active && reconciled.clearStatus) feedback.setStatus(null);
  }

  /** Hides the passphrase, the QR code, or (by default) both. */
  const hide = (shown: "reveal" | "qr" | "all" = "all") => {
    const hidesKey = shown !== "qr";
    const hidesQr = shown !== "reveal";
    if (shown === "all") discardRecoveryKeyPrint();
    setState((current) => ({
      ...current,
      qrRevealed: hidesQr ? false : current.qrRevealed,
      revealed: hidesKey ? false : current.revealed,
    }));
    // The status line reports the last disclosure, so it must not keep
    // claiming a key that is back off screen.
    if ((hidesKey && state.revealed) || (hidesQr && state.qrRevealed)) {
      feedback.setStatus(null);
    }
  };
  useRecoveryKeyPrivacy(() => {
    hide();
    setState((current) => ({ ...current, pendingDisclosure: null }));
  });

  // A copy or download can still be in flight when the identity changes. It
  // exported the key captured when it was acknowledged, so it is still worth
  // logging — but the status line describes whatever identity is on screen now,
  // and must never claim a key that was never touched.
  const reportIfCurrent = (requestedFor: string | null, report: () => void) => {
    if (activeRef.current && currentIdentityRef.current === requestedFor) {
      report();
    }
  };
  const runDisclosure = (disclosure: RecoveryKeyDisclosure) => {
    void performDisclosure({
      disclosure,
      exportRecoveryKey,
      feedback,
      log,
      logError,
      reportIfCurrent,
      seedPhrase,
      setState,
      signingFingerprint,
    });
  };
  const setPendingDisclosure = (
    pendingDisclosure: RecoveryKeyDisclosure | null,
  ) => setState((current) => ({ ...current, pendingDisclosure }));

  return {
    actions,
    cancelDisclosure: () => setPendingDisclosure(null),
    confirmDisclosure: () => {
      const acknowledged = state.pendingDisclosure;
      setPendingDisclosure(null);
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
        setPendingDisclosure(disclosure);
        return;
      }
      setPendingDisclosure(null);
      runDisclosure(disclosure);
    },
    revealed: state.revealed,
  };
}

export type RecoveryKeyDisclosureState = ReturnType<
  typeof useRecoveryKeyDisclosure
>;
