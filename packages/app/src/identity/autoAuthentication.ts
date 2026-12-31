import type { SignInOptions } from "../providers/crypto/useCryptoAuthActions";
import type { KnownAccount } from "../providers/crypto/useKnownAccount";
import {
  AUTO_PROVISIONING_IDLE,
  type AutoProvisioningStep,
} from "./autoProvisioningStatus";
import { autoRegisterFailureMessage } from "./recovery/registrationRecoveryError";

/**
 * What the autopilot runs for the current identity, when it can run anything:
 *
 * - `register`: registers the identity, or signs a key this device already
 *   binds to an account back in. It needs the root signing key and whatever a
 *   new account's registration asks the person for, and to register also system
 *   bootstrap (see {@link needsSystemBootstrap}).
 * - `initial-sign-in`: finishes the first sign-in of an account a registration
 *   committed before a reload.
 * - `device-sign-in`: signs in an install that holds no root signing key, as
 *   a paired device does not (see {@link holdsDeviceKeyOnly}).
 */
export type AutoAuthentication =
  "register" | "initial-sign-in" | "device-sign-in";

/** The identity an install holds: its fingerprint, and its root key if any. */
interface InstallIdentity {
  readonly signingFingerprint: string | null;
  readonly signingKeyPair: object | null;
}

/**
 * Whether this install holds an identity without its root signing key. A
 * device that was paired, or recovered with the recovery phrase, keeps its
 * account's public root keys, its own device key and the user encryption
 * keys, so it can never register and signs in with its device key or not at
 * all: the SDK refuses rather than fall back to a root key.
 */
export function holdsDeviceKeyOnly(identity: InstallIdentity): boolean {
  return (
    identity.signingFingerprint !== null && identity.signingKeyPair === null
  );
}

export interface AutoAuthenticationInput
  extends InstallIdentity,
    Pick<KnownAccount, "accountBinding"> {
  /** The identity, root container and database a registration needs are in. */
  readonly canRegisterCurrentIdentity: boolean;
  /**
   * Pairing and recovery adopt the identity before they commit the session
   * they signed in with, so a sign-in started in between would race theirs.
   */
  readonly identityTransitionInFlight: boolean;
  readonly isAuthenticated: boolean;
  /** The root container and the local database are both in place. */
  readonly localStoreReady: boolean;
  readonly pendingInitialSignIn: boolean;
  readonly userId: string | null;
}

/**
 * A session that names a user and is signed out was signed out on purpose (or
 * awaits its first sign-in), so only a session naming no user, the state a
 * reload leaves when no stored session survived it, signs a paired install
 * back in. A key runs nothing while the database is still being asked whether it
 * has an account: it would either register or sign back in.
 */
export function resolveAutoAuthentication(
  input: AutoAuthenticationInput,
): AutoAuthentication | null {
  if (input.canRegisterCurrentIdentity) {
    return input.accountBinding === "reading" ? null : "register";
  }
  if (input.isAuthenticated || !input.localStoreReady) return null;
  if (input.signingKeyPair !== null) {
    return input.pendingInitialSignIn && input.userId !== null
      ? "initial-sign-in"
      : null;
  }
  return holdsDeviceKeyOnly(input) &&
    !input.identityTransitionInFlight &&
    input.userId === null
    ? "device-sign-in"
    : null;
}

export const AUTO_SIGN_IN_INCOMPLETE_MESSAGE =
  "Automatic sign-in did not finish. Log in to continue.";

/** Also true if the whole account is gone, or the server was set up anew. */
export const DEVICE_REMOVED_MESSAGE =
  "This device is no longer registered with your account. It may have been removed. To use it again, pair it from a signed-in device, or restore your recovery key in Identity Manager.";

/** What a paired install that cannot sign in with its device key can do. */
export const DEVICE_KEY_RECOVERY_HINT =
  "If it keeps failing, pair this device again from a signed-in device, or restore your recovery key in Identity Manager.";

const SIGN_IN_OFFLINE_MESSAGE =
  "Automatic sign-in did not finish: no network connection. Log in once this device is back online.";

const DEVICE_SIGN_IN_FAILED_MESSAGE = `${AUTO_SIGN_IN_INCOMPLETE_MESSAGE} ${DEVICE_KEY_RECOVERY_HINT}`;

/** An install with the root key that has no device keys for its account. */
export const DEVICE_UNKNOWN_MESSAGE =
  "This device has no keys for your account. Its data was deleted here, it was removed, or it was never fully added.";

/**
 * Why a login was refused, with what the person can do about it. Read once the
 * attempt has settled, so a connection lost during it shows.
 */
export function signInFailureMessage(state: {
  /** A paired install has only its device key to sign in with. */
  readonly deviceKeyOnly: boolean;
  readonly deviceRemoved: boolean;
  readonly online: boolean;
}): string {
  if (state.deviceKeyOnly && state.deviceRemoved) return DEVICE_REMOVED_MESSAGE;
  if (!state.online) return SIGN_IN_OFFLINE_MESSAGE;
  return state.deviceKeyOnly
    ? DEVICE_SIGN_IN_FAILED_MESSAGE
    : AUTO_SIGN_IN_INCOMPLETE_MESSAGE;
}

export interface AutoAuthenticationState
  extends Pick<KnownAccount, "accountBinding"> {
  readonly accountName: string | undefined;
  /** What the autopilot can run now; null once nothing is left to run. */
  readonly authentication: AutoAuthentication | null;
  /** Why a login that was just refused was. */
  readonly describeSignInFailure: (deviceKeyOnly: boolean) => string;
  readonly login: (options?: SignInOptions) => Promise<boolean>;
  readonly registerCurrentIdentity: (options?: {
    readonly accountName?: string | undefined;
  }) => Promise<boolean>;
  /** A key recovered from its passphrase only signs in. */
  readonly recovered: boolean;
}

/**
 * Whether the autopilot waits until system bootstrap has completed. Registering
 * does: the new account's folders and self contact are made here first. An
 * account that exists has them, and an install that does not hold them yet, say
 * because it was closed before its first downloads, gets them only by signing
 * in. Waiting there would never end.
 */
export function needsSystemBootstrap(
  state: Pick<AutoAuthenticationState, "accountBinding" | "authentication">,
): boolean {
  return state.authentication === "register"
    ? state.accountBinding !== "bound"
    : state.authentication !== "device-sign-in";
}

/** Whether what the autopilot can run now, if anything, is a login alone. */
function signsInOnly(state: AutoAuthenticationState): boolean {
  return (
    state.recovered ||
    state.authentication === "initial-sign-in" ||
    state.authentication === "device-sign-in"
  );
}

/** Why a login that was refused, rather than one that threw, was. */
function refusedSignInMessage(
  state: AutoAuthenticationState,
  started: AutoAuthentication | null,
): string {
  return state.describeSignInFailure(
    started === "device-sign-in" || state.authentication === "device-sign-in",
  );
}

/**
 * One autopilot run. System bootstrap is a hard precondition of registering:
 * only register once the system containers and self contact are in place. A
 * paired install's system containers derive from the user encryption keys its
 * sign-in yields, so its sign-in cannot wait for them, and neither can that of
 * another key whose account this device knows.
 */
export function runAutoAuthentication(input: {
  readonly currentRef: { readonly current: AutoAuthenticationState };
  readonly ensureBootstrapped: () => Promise<{ readonly completed: boolean }>;
  readonly logError: (message: string, error: unknown) => void;
}): Promise<AutoProvisioningStep> {
  const { currentRef, ensureBootstrapped, logError } = input;
  const started = currentRef.current.authentication;
  const startedSignInOnly = signsInOnly(currentRef.current);
  const bootstrapped = needsSystemBootstrap(currentRef.current)
    ? ensureBootstrapped().then(({ completed }) => completed)
    : Promise.resolve(false);
  return bootstrapped
    .then((completed) => {
      // ensureBootstrapped never rejects, so a failed/incomplete run resolves
      // with completed: false — skip registration and let a later
      // status/input change re-arm the autopilot to retry bootstrap (and then
      // register).
      if (
        currentRef.current.authentication === null ||
        (!completed && needsSystemBootstrap(currentRef.current))
      ) {
        return null;
      }
      // A run that skipped bootstrap only ever signs in.
      if (started === "device-sign-in") {
        return currentRef.current.authentication === started
          ? currentRef.current.login()
          : null;
      }

      // Who entered the recovery phrase asked for the account on this install.
      return signsInOnly(currentRef.current)
        ? currentRef.current.login({ addDevice: currentRef.current.recovered })
        : currentRef.current.registerCurrentIdentity({
            accountName: currentRef.current.accountName,
          });
    })
    .then(
      // null: bootstrap did not complete and a later change re-arms the
      // autopilot, so the run is not a failure. false: the login refused or
      // the identity changed underneath; signed-out surfaces offer manual
      // login.
      (registered): AutoProvisioningStep =>
        registered === false
          ? {
              message: refusedSignInMessage(currentRef.current, started),
              status: "failed",
            }
          : AUTO_PROVISIONING_IDLE,
      (error: unknown): AutoProvisioningStep => {
        // Logged and kept, so signed-out surfaces show the reason beside
        // the manual Login fallback.
        const message =
          startedSignInOnly || signsInOnly(currentRef.current)
            ? AUTO_SIGN_IN_INCOMPLETE_MESSAGE
            : autoRegisterFailureMessage(error);
        logError(message, error);
        return { message, status: "failed" };
      },
    );
}
