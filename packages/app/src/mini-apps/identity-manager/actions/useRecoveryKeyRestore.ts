import type { SessionTwoFactorCode } from "@tearleads/client-sdk";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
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
import {
  INITIAL_RECOVERY_KEY_RESTORE_STATE,
  type PendingTwoFactorRestore,
  type RecoveryKeyRestoreEvent,
  type RecoveryKeyRestoreState,
  transitionRecoveryKeyRestore,
} from "./recoveryKeyRestoreMachine";

export type RecoveryKeyBusyState = "restore" | null;

async function runColdRecovery(input: {
  readonly feedback: RecoveryKeyFeedback;
  readonly isCurrent: () => boolean;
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
  if (!input.isCurrent()) return false;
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

interface RecoveryRestoreController {
  readonly canRestore: boolean;
  readonly dispatch: (event: RecoveryKeyRestoreEvent) => void;
  readonly feedback: RecoveryKeyFeedback;
  readonly identityTransitionInFlight: boolean;
  readonly isCurrentRequest: (request: symbol) => boolean;
  readonly restorePassphrase: string;
  readonly setRestorePassphrase: (value: string) => void;
  readonly stateRef: { current: RecoveryKeyRestoreState };
}

function handleRequestError(input: {
  readonly controller: RecoveryRestoreController;
  readonly error: unknown;
  readonly logError: (message: string, error: unknown) => void;
  readonly pending: PendingTwoFactorRestore | null;
  readonly request: symbol;
}): void {
  if (!input.controller.isCurrentRequest(input.request)) return;
  const code = twoFactorRefusal(input.error);
  if (code && input.pending) {
    input.controller.setRestorePassphrase("");
    input.controller.dispatch({
      pending: input.pending,
      prompt: code,
      request: input.request,
      type: "require-two-factor",
    });
    input.controller.feedback.setError(TWO_FACTOR_MESSAGES[code]);
    return;
  }
  input.controller.dispatch({ request: input.request, type: "finish" });
  input.logError("Failed to restore recovery key", input.error);
  input.controller.feedback.setError(unknownErrorMessage(input.error));
}

async function executeInitialRestoreRequest(input: {
  readonly controller: RecoveryRestoreController;
  readonly login: () => Promise<boolean>;
  readonly onStage: (pending: PendingTwoFactorRestore) => void;
  readonly passphrase: string;
  readonly recoverWithSeedPhrase: ReturnType<
    typeof useIdentity
  >["recoverWithSeedPhrase"];
  readonly request: symbol;
  readonly restoreSeedPhrase: (phrase: string) => Promise<void>;
  readonly tearleads: ReturnType<typeof useTearleads>;
}): Promise<"superseded" | "failed" | "restored"> {
  await input.restoreSeedPhrase(input.passphrase);
  if (!input.controller.isCurrentRequest(input.request)) return "superseded";
  input.onStage({ mode: "login" });
  const signedIn = await input.login();
  if (!input.controller.isCurrentRequest(input.request)) return "superseded";
  if (signedIn || !input.tearleads.session.deviceSignInRemoved) {
    return "restored";
  }
  input.onStage({ mode: "recover", passphrase: input.passphrase });
  const recovered = await runColdRecovery({
    feedback: input.controller.feedback,
    isCurrent: () => input.controller.isCurrentRequest(input.request),
    passphrase: input.passphrase,
    recoverWithSeedPhrase: input.recoverWithSeedPhrase,
  });
  if (!input.controller.isCurrentRequest(input.request)) return "superseded";
  return recovered ? "restored" : "failed";
}

function useInitialRecoveryRestore(controller: RecoveryRestoreController) {
  const { recoverWithSeedPhrase, restoreSeedPhrase } = useIdentity();
  const { login } = useCryptoSession();
  const tearleads = useTearleads();
  const { log, logError } = useLog();

  return async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const current = controller.stateRef.current;
    if ("request" in current || controller.identityTransitionInFlight) return;
    const passphrase = validateRestoreSubmission(controller);
    if (!passphrase) return;

    const request = Symbol("restore-recovery-key");
    controller.dispatch({ request, type: "start" });
    if (!controller.isCurrentRequest(request)) return;
    controller.feedback.setError(null);
    controller.feedback.setStatus(null);
    let pending: PendingTwoFactorRestore | null = null;
    try {
      const outcome = await executeInitialRestoreRequest({
        controller,
        login,
        onStage: (next) => {
          pending = next;
        },
        passphrase,
        recoverWithSeedPhrase,
        request,
        restoreSeedPhrase,
        tearleads,
      });
      if (outcome === "superseded") {
        controller.dispatch({ request, type: "finish" });
        return;
      }
      controller.dispatch({ request, type: "finish" });
      if (outcome === "restored") {
        controller.setRestorePassphrase("");
        controller.feedback.setStatus("Recovery key restored.");
        log("Recovery key restored");
      }
    } catch (operationError: unknown) {
      handleRequestError({
        controller,
        error: operationError,
        logError,
        pending,
        request,
      });
      controller.dispatch({ request, type: "finish" });
    }
  };
}

async function executeTwoFactorVerification(input: {
  readonly controller: RecoveryRestoreController;
  readonly loginWithSecondFactor: (
    twoFactor: SessionTwoFactorCode,
  ) => Promise<boolean>;
  readonly pending: PendingTwoFactorRestore;
  readonly recoverWithSeedPhrase: ReturnType<
    typeof useIdentity
  >["recoverWithSeedPhrase"];
  readonly request: symbol;
  readonly twoFactor: SessionTwoFactorCode;
}): Promise<boolean> {
  if (input.pending.mode === "recover") {
    return await runColdRecovery({
      feedback: input.controller.feedback,
      isCurrent: () => input.controller.isCurrentRequest(input.request),
      passphrase: input.pending.passphrase,
      recoverWithSeedPhrase: input.recoverWithSeedPhrase,
      twoFactor: input.twoFactor,
    });
  }
  const ok = await input.loginWithSecondFactor(input.twoFactor);
  if (!ok && input.controller.isCurrentRequest(input.request)) {
    input.controller.feedback.setError(
      "Could not sign in with that verification code.",
    );
  }
  return ok;
}

function useTwoFactorRecoverySubmit(controller: RecoveryRestoreController) {
  const { recoverWithSeedPhrase } = useIdentity();
  const { loginWithSecondFactor } = useCryptoSession();
  const { log, logError } = useLog();

  return async (twoFactor: SessionTwoFactorCode): Promise<boolean> => {
    const current = controller.stateRef.current;
    if (
      current.status !== "awaiting-two-factor" ||
      controller.identityTransitionInFlight
    ) {
      return false;
    }
    const { pending } = current;
    const request = Symbol("verify-recovery-2fa");
    controller.dispatch({ request, type: "submit-two-factor" });
    if (!controller.isCurrentRequest(request)) return false;
    controller.feedback.setError(null);
    controller.feedback.setStatus(null);
    try {
      const settled = await executeTwoFactorVerification({
        controller,
        loginWithSecondFactor,
        pending,
        recoverWithSeedPhrase,
        request,
        twoFactor,
      });
      if (!controller.isCurrentRequest(request)) {
        controller.dispatch({ request, type: "finish" });
        return false;
      }
      if (!settled) {
        controller.dispatch({ request, type: "retry-two-factor" });
        return false;
      }
      controller.dispatch({ request, type: "finish" });
      controller.setRestorePassphrase("");
      controller.feedback.setStatus("Recovery key restored.");
      log("Recovery key restored");
      return true;
    } catch (operationError: unknown) {
      handleRequestError({
        controller,
        error: operationError,
        logError,
        pending,
        request,
      });
      if (!controller.isCurrentRequest(request)) {
        controller.dispatch({ request, type: "finish" });
      }
      return false;
    }
  };
}

export function useRecoveryKeyRestore(feedback: RecoveryKeyFeedback) {
  const { identityTransitionInFlight, signingFingerprint } = useIdentity();
  const localKeyringLock = useLocalKeyringLock();
  const [restorePassphrase, setRestorePassphrase] = useState("");
  const [machine, setMachine] = useState<RecoveryKeyRestoreState>(
    INITIAL_RECOVERY_KEY_RESTORE_STATE,
  );
  const stateRef = useRef<RecoveryKeyRestoreState>(machine);
  const [inputIdentity, setInputIdentity] = useState(signingFingerprint);
  const canRestore = !localKeyringLock.isLocked && !identityTransitionInFlight;

  const dispatch = useCallback((event: RecoveryKeyRestoreEvent) => {
    const next = transitionRecoveryKeyRestore(stateRef.current, event);
    if (next !== stateRef.current) {
      stateRef.current = next;
      setMachine(next);
    }
  }, []);
  const clearPendingTwoFactor = useCallback(
    () => dispatch({ type: "reset" }),
    [dispatch],
  );
  const isCurrentRequest = useCallback((request: symbol) => {
    const current = stateRef.current;
    return (
      (current.status === "restoring" ||
        current.status === "verifying-two-factor") &&
      current.request === request
    );
  }, []);

  useRecoveryKeyPrivacy(() => {
    setRestorePassphrase("");
    // Switching apps to read a TOTP code triggers page-hide; keep a login-only
    // 2FA prompt alive since it holds no recovery phrase, while clearing any
    // recovery-mode prompt that carries the raw phrase.
    const current = stateRef.current;
    if (
      current.status === "awaiting-two-factor" &&
      current.pending.mode === "login"
    ) {
      return;
    }
    dispatch({ type: "reset" });
  });
  useEffect(() => {
    if (localKeyringLock.isLocked) {
      setRestorePassphrase("");
      dispatch({ type: "reset" });
    }
  }, [dispatch, localKeyringLock.isLocked]);
  useEffect(() => {
    if (inputIdentity === signingFingerprint) return;
    setInputIdentity(signingFingerprint);
    // Do not reset while a restore is actively running: restoring a different
    // passphrase intentionally updates `signingFingerprint` before `login()`.
    if (stateRef.current.status !== "restoring") {
      setRestorePassphrase("");
      dispatch({ type: "reset" });
    }
  }, [dispatch, inputIdentity, signingFingerprint]);

  const controller: RecoveryRestoreController = {
    canRestore,
    dispatch,
    feedback,
    identityTransitionInFlight,
    isCurrentRequest,
    restorePassphrase,
    setRestorePassphrase,
    stateRef,
  };
  const restoreRecoveryKey = useInitialRecoveryRestore(controller);
  const submitTwoFactor = useTwoFactorRecoverySubmit(controller);

  return {
    busy:
      machine.status === "restoring" ||
      machine.status === "draining" ||
      machine.status === "verifying-two-factor"
        ? ("restore" as const)
        : null,
    canRestore,
    clearPendingTwoFactor,
    identityTransitionInFlight,
    restorePassphrase,
    restoreRecoveryKey,
    setRestorePassphrase,
    submitTwoFactor,
    twoFactorPrompt:
      machine.status === "awaiting-two-factor" ||
      machine.status === "verifying-two-factor"
        ? machine.prompt
        : null,
  };
}
