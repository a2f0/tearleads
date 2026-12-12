import { useEffect } from "react";
import {
  type LocalCryptoSessionPersistence,
  type PersistedCryptoSessionContext,
  persistableCryptoSessionContext,
  queueCryptoSessionPersistence,
} from "./localCryptoSessionPersistence";

export interface PersistableCryptoSessionState
  extends PersistedCryptoSessionContext {
  /**
   * Whether the SDK session's `userId` was acknowledged by the server for the
   * active signing identity. A locally chosen user ID is never persisted as
   * this identity's account: a later restore would replay it through the
   * session's fingerprint binding as if the server had confirmed it.
   */
  readonly userIdAcknowledged: boolean;
}

export function usePersistCryptoSession(input: {
  readonly checkedFingerprint: string | null;
  /**
   * Whether this device has stored the current identity. Storing it creates
   * the keyring session the record is sealed under, and pairing and recovery
   * sign in before they store it: a write attempted earlier finds no session,
   * writes nothing, and nothing asks again, so the write waits for the
   * identity instead.
   */
  readonly identityStored: boolean;
  readonly localPersistence: LocalCryptoSessionPersistence | null;
  readonly logError: (message: string, error: unknown) => void;
  readonly sessionState: PersistableCryptoSessionState;
  readonly signingFingerprint: string | null;
}) {
  const {
    checkedFingerprint,
    identityStored,
    localPersistence,
    logError,
    sessionState: {
      authToken,
      containerId,
      defaultOrganizationId,
      isAuthenticated,
      isRoot,
      organizationId,
      rootAcknowledgments,
      twoFactorDeviceToken,
      userIdAcknowledged,
    },
    signingFingerprint,
  } = input;
  const { pendingInitialSignIn, userId } = persistableCryptoSessionContext(
    input.sessionState,
    userIdAcknowledged,
  );
  useEffect(() => {
    if (
      !localPersistence ||
      !signingFingerprint ||
      !identityStored ||
      checkedFingerprint !== signingFingerprint
    ) {
      return;
    }

    // A full empty context is used while locking or switching identities. Keep
    // the prior per-identity record intact so returning to that identity can
    // restore its session rather than treating the transition as a logout.
    if (
      !authToken &&
      !containerId &&
      !defaultOrganizationId &&
      !organizationId &&
      !userId
    ) {
      return;
    }

    void queueCryptoSessionPersistence({
      context: {
        authToken,
        containerId,
        defaultOrganizationId,
        isAuthenticated,
        isRoot,
        organizationId,
        pendingInitialSignIn,
        rootAcknowledgments,
        twoFactorDeviceToken,
        userId,
      },
      localPersistence,
      signingFingerprint,
    }).catch((error: unknown) => {
      logError("Failed to persist crypto session", error);
    });
  }, [
    authToken,
    checkedFingerprint,
    containerId,
    defaultOrganizationId,
    identityStored,
    isAuthenticated,
    isRoot,
    localPersistence,
    logError,
    organizationId,
    pendingInitialSignIn,
    rootAcknowledgments,
    signingFingerprint,
    twoFactorDeviceToken,
    userId,
  ]);
}
