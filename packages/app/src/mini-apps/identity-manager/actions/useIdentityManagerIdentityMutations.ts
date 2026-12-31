import type { SessionTwoFactorCode } from "@tearleads/client-sdk";
import { useCallback, useState } from "react";
import { useAutoProvisioningStatus } from "../../../identity/autoProvisioningStatus";
import { registrationFailureMessage } from "../../../identity/recovery/registrationRecoveryError";
import { useAuthenticateAction } from "../../../identity/useAuthenticateAction";
import type { IdentityContextValue } from "../../../providers/identity/IdentityProvider";
import type { useLog } from "../../../providers/logging/LogProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import type { IdentityBusyState } from "../toolbar/IdentityManagerActionToolbar";
import { useDestroyIdentityDialog } from "./useDestroyIdentityDialog";

type LogContextValue = ReturnType<typeof useLog>;

export function useIdentityManagerIdentityMutations({
  clearSessionError,
  clearSessions,
  destroyKey,
  hasAccountSession,
  logError,
  signingFingerprint,
  registerCurrentIdentity,
}: {
  clearSessionError: () => void;
  clearSessions: () => void;
  destroyKey: IdentityContextValue["destroyKey"];
  /**
   * The session names a user whose first sign-in is not still owed: it has
   * signed in, or was signed out, since.
   */
  hasAccountSession: boolean;
  logError: LogContextValue["logError"];
  signingFingerprint: string | null;
  registerCurrentIdentity: () => Promise<boolean>;
}) {
  // Authentication (with its network-aware failure reason) is shared with the
  // Org Manager gate; registration stays local to this view. Merge the two into
  // the single busy/error the layout renders.
  // Destructure the stable action fns rather than depending on the hook's
  // result object, whose identity changes every render and would defeat the
  // useCallback memoization below.
  const {
    addDeviceLabel,
    authenticate: runAuthenticate,
    authenticating,
    clearError: clearAuthError,
    error: authError,
    twoFactorPrompt,
  } = useAuthenticateAction();
  const tearleads = useTearleads();
  const [registerError, setRegisterError] = useState<string | null>(null);
  const [registering, setRegistering] = useState(false);
  const onDestroyed = useCallback(() => {
    clearSessions();
    setRegisterError(null);
    clearAuthError();
    clearSessionError();
  }, [clearSessions, clearAuthError, clearSessionError]);
  const destroyDialog = useDestroyIdentityDialog({
    destroyKey,
    signingFingerprint,
    onDestroyed,
  });

  // Registration and authentication share one error line, so each clears the
  // other's on start — otherwise a stale "Could not register key." would win the
  // `??` below and mask a later authenticate outcome.
  const handleRegisterIdentity = useCallback(async () => {
    setRegistering(true);
    setRegisterError(null);
    clearAuthError();
    // Clear any stale `device_unknown` refusal from an earlier Login press so a
    // failed Register on an unregistered identity reports its own error instead
    // of hiding behind "no keys for your account"; a duplicate-key or bound
    // identity re-establishes `device_unknown` during sign-back-in.
    if (tearleads.session.snapshot.signInRefusal === "device_unknown") {
      tearleads.session.setContext({ signInRefusal: null });
    }
    try {
      const registered = await registerCurrentIdentity();
      // An install that was refused as its account's device has a better reason.
      if (!registered && tearleads.session.snapshot.signInRefusal === null) {
        setRegisterError("Could not register key.");
      }
    } catch (error: unknown) {
      logError("Failed to register key", error);
      setRegisterError(registrationFailureMessage(error));
    } finally {
      setRegistering(false);
    }
  }, [clearAuthError, logError, registerCurrentIdentity, tearleads]);

  const authenticate = useCallback(
    async (twoFactor?: SessionTwoFactorCode) => {
      setRegisterError(null);
      return runAuthenticate(twoFactor);
    },
    [runAuthenticate],
  );

  const identityBusy: IdentityBusyState = destroyDialog.destroying
    ? "transition"
    : registering
      ? "register"
      : authenticating
        ? "authenticate"
        : null;
  // A sign-in or registration the autopilot gave up on leaves the person at
  // these controls, so its reason shows beside them until they act: not
  // while their own Login or Register is in flight, and not once the session
  // has an account, since a sign-in has landed since.
  const { registration } = useAutoProvisioningStatus();
  const autoFailure =
    identityBusy === null &&
    !hasAccountSession &&
    registration.status === "failed"
      ? registration.message
      : null;
  const identityError = registerError ?? authError ?? autoFailure;

  return {
    ...destroyDialog,
    addDeviceLabel,
    authenticate,
    handleRegisterIdentity,
    identityBusy,
    identityError,
    twoFactorPrompt,
  };
}
