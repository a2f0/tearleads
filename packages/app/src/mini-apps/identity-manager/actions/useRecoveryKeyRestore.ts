import type {
  SessionTwoFactorCode,
  TwoFactorLoginErrorCode,
} from "@tearleads/client-sdk";
import { type FormEvent, useCallback, useRef, useState } from "react";
import type { RecoveryKeyFeedback } from "../../../components/identity/recovery-key/useRecoveryKeyDisclosure";
import { parseSeedPhraseFileText } from "../../../identity/seedPhraseBackup";
import {
  TWO_FACTOR_MESSAGES,
  twoFactorRefusal,
} from "../../../identity/useAuthenticateAction";
import { useRecoveryKeyPrivacy } from "../../../identity/useRecoveryKeyPrivacy";
import { useCryptoSession } from "../../../providers/crypto/CryptoSessionProvider";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { useLocalKeyringLock } from "../../../providers/local-keyring/LocalKeyringLockProvider";
import { useLog } from "../../../providers/logging/LogProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";

export type RecoveryKeyBusyState = "restore" | null;

type PendingTwoFactorRestore =
  | { readonly mode: "login" }
  | { readonly mode: "recover"; readonly passphrase: string };

async function runColdRecovery(input: {
  readonly feedback: RecoveryKeyFeedback;
  readonly passphrase: string;
  readonly recoverWithSeedPhrase: ReturnType<
    typeof useIdentity
  >["recoverWithSeedPhrase"];
  readonly twoFactor?: SessionTwoFactorCode | undefined;
}): Promise<boolean> {
  const recovery = await input.recoverWithSeedPhrase(
    input.passphrase,
    input.twoFactor ? { twoFactor: input.twoFactor } : undefined,
  );
  if (recovery.status === "recovered") return true;
  input.feedback.setError(
    recovery.status === "invalid_seed_phrase"
      ? "Invalid recovery key passphrase."
      : recovery.reason,
  );
  return false;
}

function validateRestoreSubmission(input: {
  readonly canRestore: boolean;
  readonly feedback: RecoveryKeyFeedback;
  readonly restorePassphrase: string;
}): string | null {
  const passphrase = parseSeedPhraseFileText(input.restorePassphrase).replace(
    /\s+/g,
    " ",
  );
  if (!passphrase) {
    input.feedback.setError("Enter the recovery key passphrase.");
    input.feedback.setStatus(null);
    return null;
  }
  if (!input.canRestore) {
    input.feedback.setError(
      "Unlock the local keychain to restore a recovery key.",
    );
    input.feedback.setStatus(null);
    return null;
  }
  return passphrase;
}

async function executeInitialRestore(input: {
  readonly feedback: RecoveryKeyFeedback;
  readonly login: () => Promise<boolean>;
  readonly onStage: (pending: PendingTwoFactorRestore) => void;
  readonly passphrase: string;
  readonly recoverWithSeedPhrase: ReturnType<
    typeof useIdentity
  >["recoverWithSeedPhrase"];
  readonly restoreSeedPhrase: (phrase: string) => Promise<void>;
  readonly tearleads: ReturnType<typeof useTearleads>;
}): Promise<boolean> {
  await input.restoreSeedPhrase(input.passphrase);
  input.onStage({ mode: "login" });
  const signedIn = await input.login();
  if (signedIn || !input.tearleads.session.deviceSignInRemoved) {
    return true;
  }
  input.onStage({ mode: "recover", passphrase: input.passphrase });
  return await runColdRecovery({
    feedback: input.feedback,
    passphrase: input.passphrase,
    recoverWithSeedPhrase: input.recoverWithSeedPhrase,
  });
}

function handleRecoveryRestoreError(input: {
  readonly error: unknown;
  readonly feedback: RecoveryKeyFeedback;
  readonly logError: (message: string, error: unknown) => void;
  readonly pending: PendingTwoFactorRestore | null;
  readonly pendingTwoFactorRef: { current: PendingTwoFactorRestore | null };
  readonly setTwoFactorPrompt: (code: TwoFactorLoginErrorCode | null) => void;
}): void {
  const code = twoFactorRefusal(input.error);
  if (code && input.pending) {
    input.pendingTwoFactorRef.current = input.pending;
    input.setTwoFactorPrompt(code);
    input.feedback.setError(TWO_FACTOR_MESSAGES[code]);
    return;
  }
  input.logError("Failed to restore recovery key", input.error);
  input.feedback.setError(unknownErrorMessage(input.error));
}

interface RecoveryRestoreActionInput {
  readonly canRestore: boolean;
  readonly clearPendingTwoFactor: () => void;
  readonly feedback: RecoveryKeyFeedback;
  readonly identityTransitionInFlight: boolean;
  readonly pendingTwoFactorRef: { current: PendingTwoFactorRestore | null };
  readonly restorePassphrase: string;
  readonly restoringRef: { current: boolean };
  readonly setBusy: (busy: RecoveryKeyBusyState) => void;
  readonly setRestorePassphrase: (value: string) => void;
  readonly setTwoFactorPrompt: (code: TwoFactorLoginErrorCode | null) => void;
}

function useInitialRecoveryRestore(input: RecoveryRestoreActionInput) {
  const { recoverWithSeedPhrase, restoreSeedPhrase } = useIdentity();
  const { login } = useCryptoSession();
  const tearleads = useTearleads();
  const { log, logError } = useLog();

  return async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (input.restoringRef.current || input.identityTransitionInFlight) return;
    const passphrase = validateRestoreSubmission(input);
    if (!passphrase) return;

    input.restoringRef.current = true;
    input.setBusy("restore");
    input.feedback.setError(null);
    input.feedback.setStatus(null);
    input.clearPendingTwoFactor();
    let pending: PendingTwoFactorRestore | null = null;
    try {
      const settled = await executeInitialRestore({
        feedback: input.feedback,
        login,
        onStage: (next) => {
          pending = next;
        },
        passphrase,
        recoverWithSeedPhrase,
        restoreSeedPhrase,
        tearleads,
      });
      if (!settled) return;
      input.setRestorePassphrase("");
      input.feedback.setStatus("Recovery key restored.");
      log("Recovery key restored");
    } catch (operationError: unknown) {
      handleRecoveryRestoreError({
        error: operationError,
        feedback: input.feedback,
        logError,
        pending,
        pendingTwoFactorRef: input.pendingTwoFactorRef,
        setTwoFactorPrompt: input.setTwoFactorPrompt,
      });
    } finally {
      input.restoringRef.current = false;
      input.setBusy(null);
    }
  };
}

function useTwoFactorRecoverySubmit(input: RecoveryRestoreActionInput) {
  const { recoverWithSeedPhrase } = useIdentity();
  const { loginWithSecondFactor } = useCryptoSession();
  const { log, logError } = useLog();

  return async (twoFactor: SessionTwoFactorCode): Promise<boolean> => {
    const pending = input.pendingTwoFactorRef.current;
    if (
      !pending ||
      input.restoringRef.current ||
      input.identityTransitionInFlight
    ) {
      return false;
    }
    input.restoringRef.current = true;
    input.setBusy("restore");
    input.feedback.setError(null);
    input.feedback.setStatus(null);
    try {
      const settled =
        pending.mode === "recover"
          ? await runColdRecovery({
              feedback: input.feedback,
              passphrase: pending.passphrase,
              recoverWithSeedPhrase,
              twoFactor,
            })
          : await loginWithSecondFactor(twoFactor);
      if (!settled) return false;
      input.clearPendingTwoFactor();
      input.setRestorePassphrase("");
      input.feedback.setStatus("Recovery key restored.");
      log("Recovery key restored");
      return true;
    } catch (operationError: unknown) {
      handleRecoveryRestoreError({
        error: operationError,
        feedback: input.feedback,
        logError,
        pending,
        pendingTwoFactorRef: input.pendingTwoFactorRef,
        setTwoFactorPrompt: input.setTwoFactorPrompt,
      });
      return false;
    } finally {
      input.restoringRef.current = false;
      input.setBusy(null);
    }
  };
}

function useRecoveryRestoreActions(input: RecoveryRestoreActionInput) {
  const restoreRecoveryKey = useInitialRecoveryRestore(input);
  const submitTwoFactor = useTwoFactorRecoverySubmit(input);
  return { restoreRecoveryKey, submitTwoFactor };
}

export function useRecoveryKeyRestore(feedback: RecoveryKeyFeedback) {
  const { identityTransitionInFlight, signingFingerprint } = useIdentity();
  const localKeyringLock = useLocalKeyringLock();
  const [restorePassphrase, setRestorePassphrase] = useState("");
  const [busy, setBusy] = useState<RecoveryKeyBusyState>(null);
  const [twoFactorPrompt, setTwoFactorPrompt] =
    useState<TwoFactorLoginErrorCode | null>(null);
  const [inputIdentity, setInputIdentity] = useState(signingFingerprint);
  const canRestore = !localKeyringLock.isLocked && !identityTransitionInFlight;
  const restoringRef = useRef(false);
  const pendingTwoFactorRef = useRef<PendingTwoFactorRestore | null>(null);

  const clearPendingTwoFactor = useCallback(() => {
    pendingTwoFactorRef.current = null;
    setTwoFactorPrompt(null);
  }, []);

  useRecoveryKeyPrivacy(() => {
    setRestorePassphrase("");
    clearPendingTwoFactor();
  });
  if (
    inputIdentity !== signingFingerprint ||
    (localKeyringLock.isLocked &&
      (restorePassphrase !== "" || twoFactorPrompt !== null))
  ) {
    setInputIdentity(signingFingerprint);
    setRestorePassphrase("");
    pendingTwoFactorRef.current = null;
    if (twoFactorPrompt !== null) setTwoFactorPrompt(null);
  }

  const { restoreRecoveryKey, submitTwoFactor } = useRecoveryRestoreActions({
    canRestore,
    clearPendingTwoFactor,
    feedback,
    identityTransitionInFlight,
    pendingTwoFactorRef,
    restorePassphrase,
    restoringRef,
    setBusy,
    setRestorePassphrase,
    setTwoFactorPrompt,
  });

  return {
    busy,
    canRestore,
    clearPendingTwoFactor,
    identityTransitionInFlight,
    restorePassphrase,
    restoreRecoveryKey,
    setRestorePassphrase,
    submitTwoFactor,
    twoFactorPrompt,
  };
}
