import { type FormEvent, useRef, useState } from "react";
import type { RecoveryKeyFeedback } from "../../../components/identity/recovery-key/useRecoveryKeyDisclosure";
import { parseSeedPhraseFileText } from "../../../identity/seedPhraseBackup";
import { useRecoveryKeyPrivacy } from "../../../identity/useRecoveryKeyPrivacy";
import { useCryptoSession } from "../../../providers/crypto/CryptoSessionProvider";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { useLocalKeyringLock } from "../../../providers/local-keyring/LocalKeyringLockProvider";
import { useLog } from "../../../providers/logging/LogProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";

export type RecoveryKeyBusyState = "restore" | null;

async function recoverIfDeviceRemoved(input: {
  readonly deviceSignInRemoved: boolean;
  readonly feedback: RecoveryKeyFeedback;
  readonly passphrase: string;
  readonly recoverWithSeedPhrase: ReturnType<
    typeof useIdentity
  >["recoverWithSeedPhrase"];
  readonly signedIn: boolean;
}): Promise<boolean> {
  if (input.signedIn || !input.deviceSignInRemoved) return true;
  const recovery = await input.recoverWithSeedPhrase(input.passphrase);
  if (recovery.status === "recovered") return true;
  input.feedback.setError(
    recovery.status === "invalid_seed_phrase"
      ? "Invalid recovery key passphrase."
      : recovery.reason,
  );
  return false;
}

export function useRecoveryKeyRestore(feedback: RecoveryKeyFeedback) {
  const {
    identityTransitionInFlight,
    recoverWithSeedPhrase,
    restoreSeedPhrase,
    signingFingerprint,
  } = useIdentity();
  const { login } = useCryptoSession();
  const tearleads = useTearleads();
  const localKeyringLock = useLocalKeyringLock();
  const { log, logError } = useLog();
  const [restorePassphrase, setRestorePassphrase] = useState("");
  const [busy, setBusy] = useState<RecoveryKeyBusyState>(null);
  const [inputIdentity, setInputIdentity] = useState(signingFingerprint);
  const canRestore = !localKeyringLock.isLocked && !identityTransitionInFlight;
  const restoringRef = useRef(false);
  useRecoveryKeyPrivacy(() => setRestorePassphrase(""));
  if (
    inputIdentity !== signingFingerprint ||
    (localKeyringLock.isLocked && restorePassphrase !== "")
  ) {
    setInputIdentity(signingFingerprint);
    setRestorePassphrase("");
  }

  const restoreRecoveryKey = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (restoringRef.current || identityTransitionInFlight) return;

    const passphrase = parseSeedPhraseFileText(restorePassphrase).replace(
      /\s+/g,
      " ",
    );
    if (!passphrase) {
      feedback.setError("Enter the recovery key passphrase.");
      feedback.setStatus(null);
      return;
    }
    if (!canRestore) {
      feedback.setError("Unlock the local keychain to restore a recovery key.");
      feedback.setStatus(null);
      return;
    }

    restoringRef.current = true;
    setBusy("restore");
    feedback.setError(null);
    feedback.setStatus(null);
    try {
      await restoreSeedPhrase(passphrase);
      const signedIn = await login();
      const settled = await recoverIfDeviceRemoved({
        deviceSignInRemoved: tearleads.session.deviceSignInRemoved,
        feedback,
        passphrase,
        recoverWithSeedPhrase,
        signedIn,
      });
      if (!settled) return;
      setRestorePassphrase("");
      feedback.setStatus("Recovery key restored.");
      log("Recovery key restored");
    } catch (operationError: unknown) {
      logError("Failed to restore recovery key", operationError);
      feedback.setError(unknownErrorMessage(operationError));
    } finally {
      restoringRef.current = false;
      setBusy(null);
    }
  };

  return {
    busy,
    canRestore,
    identityTransitionInFlight,
    restorePassphrase,
    restoreRecoveryKey,
    setRestorePassphrase,
  };
}
