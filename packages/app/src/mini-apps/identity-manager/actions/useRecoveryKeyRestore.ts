import type { SessionTwoFactorCode } from "@tearleads/client-sdk";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { RecoveryKeyFeedback } from "../../../components/identity/recovery-key/useRecoveryKeyDisclosure";
import { parseSeedPhraseFileText } from "../../../identity/recovery/seedPhraseBackup";
import { useRecoveryKeyPrivacy } from "../../../identity/recovery/useRecoveryKeyPrivacy";
import {
  TWO_FACTOR_MESSAGES,
  twoFactorRefusal,
} from "../../../identity/useAuthenticateAction";
import {
  type CryptoSessionContextValue,
  useCryptoSession,
  useOptionalCryptoAuthHold,
} from "../../../providers/crypto/CryptoSessionProvider";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { useLocalKeyringLock } from "../../../providers/local-keyring/LocalKeyringLockProvider";
import { useLog } from "../../../providers/logging/LogProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";
import {
  INITIAL_RECOVERY_KEY_RESTORE_STATE,
  matchesActiveRequest,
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
  readonly pendingRecoveryPassphraseRef: { current: string | null };
  readonly restorePassphrase: string;
  readonly setRestorePassphrase: (value: string) => void;
  readonly stateRef: { current: RecoveryKeyRestoreState };
}

function handleRequestError(input: {
  readonly controller: RecoveryRestoreController;
  readonly error: unknown;
  readonly logError: (message: string, error: unknown) => void;
  readonly passphrase?: string | null | undefined;
  readonly pending: PendingTwoFactorRestore | null;
  readonly request: symbol;
}): void {
  if (!input.controller.isCurrentRequest(input.request)) return;
  const code = twoFactorRefusal(input.error);
  if (code && input.pending) {
    input.controller.setRestorePassphrase("");
    input.controller.pendingRecoveryPassphraseRef.current =
      input.pending === "recover" ? (input.passphrase ?? null) : null;
    input.controller.dispatch({
      pending: input.pending,
      prompt: code,
      request: input.request,
      type: "require-two-factor",
    });
    input.controller.feedback.setError(TWO_FACTOR_MESSAGES[code]);
    return;
  }
  input.controller.pendingRecoveryPassphraseRef.current = null;
  input.controller.dispatch({ request: input.request, type: "finish" });
  input.logError("Failed to restore recovery key", input.error);
  input.controller.feedback.setError(unknownErrorMessage(input.error));
}

async function executeInitialRestoreRequest(input: {
  readonly controller: RecoveryRestoreController;
  readonly login: CryptoSessionContextValue["login"];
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
  input.onStage("login");
  // Entering the phrase asks for the account on this install.
  const signedIn = await input.login({ addDevice: true });
  if (!input.controller.isCurrentRequest(input.request)) return "superseded";
  if (signedIn || !input.tearleads.session.deviceSignInRemoved) {
    return "restored";
  }
  input.onStage("recover");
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
  const acquireAuthHold = useOptionalCryptoAuthHold();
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
    // Hold system-container bootstrap across the restore + login handoff so
    // the newly opened identity database does not provision a local-only
    // pre-auth Contacts folder before login() establishes the account session.
    const releaseAuthHold = acquireAuthHold();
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
        passphrase,
        pending,
        request,
      });
      controller.dispatch({ request, type: "finish" });
    } finally {
      releaseAuthHold();
    }
  };
}

async function executeTwoFactorVerification(input: {
  readonly controller: RecoveryRestoreController;
  readonly loginWithSecondFactor: CryptoSessionContextValue["loginWithSecondFactor"];
  readonly passphrase: string | null;
  readonly pending: PendingTwoFactorRestore;
  readonly recoverWithSeedPhrase: ReturnType<
    typeof useIdentity
  >["recoverWithSeedPhrase"];
  readonly request: symbol;
  readonly twoFactor: SessionTwoFactorCode;
}): Promise<boolean> {
  if (input.pending === "recover") {
    if (!input.passphrase) {
      input.controller.feedback.setError(
        "Re-enter your recovery key passphrase to finish recovery.",
      );
      return false;
    }
    return await runColdRecovery({
      feedback: input.controller.feedback,
      isCurrent: () => input.controller.isCurrentRequest(input.request),
      passphrase: input.passphrase,
      recoverWithSeedPhrase: input.recoverWithSeedPhrase,
      twoFactor: input.twoFactor,
    });
  }
  const ok = await input.loginWithSecondFactor(input.twoFactor, {
    addDevice: true,
  });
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
    const passphrase = controller.pendingRecoveryPassphraseRef.current;
    const request = Symbol("verify-recovery-2fa");
    controller.dispatch({ request, type: "submit-two-factor" });
    if (!controller.isCurrentRequest(request)) return false;
    controller.feedback.setError(null);
    controller.feedback.setStatus(null);
    try {
      const settled = await executeTwoFactorVerification({
        controller,
        loginWithSecondFactor,
        passphrase,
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
      controller.pendingRecoveryPassphraseRef.current = null;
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
        passphrase,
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

function useRecoveryRestoreResetEffects(input: {
  readonly dispatch: (event: RecoveryKeyRestoreEvent) => void;
  readonly isLocked: boolean;
  readonly pendingRecoveryPassphraseRef: { current: string | null };
  readonly setRestorePassphrase: (value: string) => void;
  readonly signingFingerprint: string | null;
  readonly stateRef: { current: RecoveryKeyRestoreState };
}) {
  const {
    dispatch,
    isLocked,
    pendingRecoveryPassphraseRef,
    setRestorePassphrase,
    signingFingerprint,
    stateRef,
  } = input;
  const [inputIdentity, setInputIdentity] = useState(signingFingerprint);

  useEffect(
    () => () => {
      pendingRecoveryPassphraseRef.current = null;
    },
    [pendingRecoveryPassphraseRef],
  );
  useRecoveryKeyPrivacy(() => {
    setRestorePassphrase("");
    // Switching to an authenticator app to copy a TOTP code triggers page-hide;
    // keep the active 2FA prompt alive (the visible phrase input was already
    // cleared and the recovery phrase lives only in a non-rendered ref wiped on
    // lock, cancel, unmount, or completion).
    if (stateRef.current.status === "awaiting-two-factor") return;
    pendingRecoveryPassphraseRef.current = null;
    dispatch({ type: "reset" });
  });
  useEffect(() => {
    if (!isLocked) return;
    setRestorePassphrase("");
    pendingRecoveryPassphraseRef.current = null;
    dispatch({ type: "reset" });
  }, [dispatch, isLocked, pendingRecoveryPassphraseRef, setRestorePassphrase]);
  useEffect(() => {
    if (inputIdentity === signingFingerprint) return;
    setInputIdentity(signingFingerprint);
    // Do not reset while a restore is actively running: restoring a different
    // passphrase intentionally updates `signingFingerprint` before `login()`.
    if (stateRef.current.status !== "restoring") {
      setRestorePassphrase("");
      pendingRecoveryPassphraseRef.current = null;
      dispatch({ type: "reset" });
    }
  }, [
    dispatch,
    inputIdentity,
    pendingRecoveryPassphraseRef,
    setRestorePassphrase,
    signingFingerprint,
    stateRef,
  ]);
}

export function useRecoveryKeyRestore(feedback: RecoveryKeyFeedback) {
  const { identityTransitionInFlight, signingFingerprint } = useIdentity();
  const localKeyringLock = useLocalKeyringLock();
  const [restorePassphrase, setRestorePassphrase] = useState("");
  const [machine, setMachine] = useState<RecoveryKeyRestoreState>(
    INITIAL_RECOVERY_KEY_RESTORE_STATE,
  );
  const stateRef = useRef<RecoveryKeyRestoreState>(machine);
  const pendingRecoveryPassphraseRef = useRef<string | null>(null);
  const canRestore = !localKeyringLock.isLocked && !identityTransitionInFlight;

  const dispatch = useCallback((event: RecoveryKeyRestoreEvent) => {
    const next = transitionRecoveryKeyRestore(stateRef.current, event);
    if (next !== stateRef.current) {
      stateRef.current = next;
      setMachine(next);
    }
  }, []);
  const clearPendingTwoFactor = useCallback(() => {
    pendingRecoveryPassphraseRef.current = null;
    dispatch({ type: "reset" });
  }, [dispatch]);
  const isCurrentRequest = useCallback(
    (request: symbol) => matchesActiveRequest(stateRef.current, request),
    [],
  );

  useRecoveryRestoreResetEffects({
    dispatch,
    isLocked: localKeyringLock.isLocked,
    pendingRecoveryPassphraseRef,
    setRestorePassphrase,
    signingFingerprint,
    stateRef,
  });

  const controller: RecoveryRestoreController = {
    canRestore,
    dispatch,
    feedback,
    identityTransitionInFlight,
    isCurrentRequest,
    pendingRecoveryPassphraseRef,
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
