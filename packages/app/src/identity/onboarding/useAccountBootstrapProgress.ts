import { useCryptoSession } from "../../providers/crypto/CryptoSessionProvider";
import { useDatabase } from "../../providers/db/DatabaseProvider";
import { useAppHostConfig } from "../../providers/host/AppHostConfigProvider";
import { useIdentity } from "../../providers/identity/IdentityProvider";
import { useLocalKeyringLock } from "../../providers/local-keyring/LocalKeyringLockProvider";
import { useSystemBootstrap } from "../../providers/system-bootstrap/SystemBootstrapProvider";
import { holdsDeviceKeyOnly } from "../autoAuthentication";
import { useAutoProvisioningStatus } from "../autoProvisioningStatus";
import {
  type AccountBootstrapCopy,
  type AccountBootstrapPhase,
  accountBootstrapCopy,
  resolveAccountBootstrapPhase,
} from "./accountBootstrapPhase";

/**
 * The current account's {@link AccountBootstrapPhase}, so a surface gated on
 * sign-in can show progress while the account is still being restored,
 * created, or signed in, instead of asking the user to log in.
 */
export function useAccountBootstrapPhase(): AccountBootstrapPhase {
  const { features } = useAppHostConfig().profile;
  const { isLocked } = useLocalKeyringLock();
  const identity = useIdentity();
  const session = useCryptoSession();
  const { status: databaseStatus } = useDatabase();
  const { status: systemBootstrapStatus } = useSystemBootstrap();
  const autoProvisioning = useAutoProvisioningStatus();

  return resolveAccountBootstrapPhase({
    onboardingPhase: autoProvisioning.onboarding?.state.status,
    awaitingAccountName: autoProvisioning.accountNaming.status === "awaiting",
    autoGenerateIdentity: features.autoGenerateIdentity,
    autoProvisioningEnabled: autoProvisioning.enabled,
    autoRegisterIdentity: features.autoRegisterIdentity,
    databaseFailed: databaseStatus === "error",
    deviceKeyOnly: holdsDeviceKeyOnly(identity),
    generation: autoProvisioning.generation.status,
    hasSigningKey: identity.signingFingerprint !== null,
    identityDestroyed: identity.identityDestroyed,
    identityRestored:
      autoProvisioning.recovered === true ||
      (identity.signingFingerprint !== null &&
        identity.localIdentityRestoredFingerprint ===
          identity.signingFingerprint),
    identityTransitionInFlight: identity.identityTransitionInFlight,
    isAuthenticated: session.isAuthenticated,
    isLocked,
    lacksDeviceKeys: session.lacksDeviceKeys,
    legalTerms: autoProvisioning.legalTerms,
    localIdentityRestoreSettled: identity.localIdentityRestoreSettled,
    pendingInitialSignIn: session.pendingInitialSignIn,
    registration: autoProvisioning.registration.status,
    sessionRestoreSettled: session.sessionRestoreSettled,
    systemBootstrapStatus,
    userId: session.userId,
  });
}

/** Progress copy while the account is bootstrapping, or null once it is not. */
export function useAccountBootstrapProgress(): AccountBootstrapCopy | null {
  return accountBootstrapCopy(useAccountBootstrapPhase());
}
