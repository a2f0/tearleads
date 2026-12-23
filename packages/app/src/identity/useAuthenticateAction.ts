import type {
  SessionTwoFactorCode,
  TwoFactorLoginErrorCode,
} from "@tearleads/client-sdk";
import { useCallback, useReducer, useRef } from "react";
import {
  SignInDatabaseUnavailableError,
  useCryptoSession,
} from "../providers/crypto/CryptoSessionProvider";
import { useLog } from "../providers/logging/LogProvider";
import { useTearleads } from "../providers/sdk/TearleadsProvider";
import { useTearleadsExternalValue } from "../providers/sdk/useTearleadsSubscription";
import {
  INITIAL_AUTHENTICATE_ACTION_STATE,
  transitionAuthenticateAction,
} from "./authenticateActionMachine";
import {
  DEVICE_KEY_RECOVERY_HINT,
  DEVICE_REMOVED_MESSAGE,
  holdsDeviceKeyOnly,
} from "./autoAuthentication";
import {
  IDENTITY_ACKNOWLEDGMENT_MISMATCH_MESSAGE,
  isIdentityAcknowledgmentMismatch,
} from "./identityAcknowledgmentMismatch";

export const TWO_FACTOR_MESSAGES: Readonly<
  Record<TwoFactorLoginErrorCode, string>
> = {
  two_factor_invalid: "That code did not match. Try again.",
  two_factor_locked:
    "Too many incorrect codes. Wait 15 minutes, then try again.",
  two_factor_required: "Enter the code from your authenticator app.",
};

function isTwoFactorPromptCode(code: unknown): code is TwoFactorLoginErrorCode {
  return typeof code === "string" && Object.hasOwn(TWO_FACTOR_MESSAGES, code);
}

/** The second factor a refused sign-in asks for, matched like suspension. */
export function twoFactorRefusal(
  error: unknown,
): TwoFactorLoginErrorCode | null {
  if (!(error instanceof Error) || error.name !== "TwoFactorLoginError") {
    return null;
  }
  const code = Reflect.get(error, "code");
  return isTwoFactorPromptCode(code) ? code : null;
}

export const SIGN_IN_DATABASE_UNAVAILABLE_MESSAGE =
  "This device's local database could not start, so it cannot sign in. Log in to try again, or reload.";

export const ACCOUNT_SUSPENDED_MESSAGE =
  "This account is suspended. Contact support to restore access.";

/** The SDK's terminal refusal for an account a platform operator suspended. */
function isAccountSuspended(error: unknown): boolean {
  return error instanceof Error && error.name === "AccountSuspendedError";
}

/**
 * Human-facing reason for a failed authentication attempt. Three causes are
 * worth calling out on their own. A suspended account cannot sign in until the
 * suspension is lifted, so retrying will not help. A server that answered this
 * identity with a different account is an integrity refusal, never a
 * connectivity problem. A paired install whose device key does not sign in is
 * told the way out. A lost connection: browser and native shells bind a
 * live connectivity source, so an offline store means that source observed a
 * device connectivity loss. A backend request failure alone keeps the store
 * online and reports the generic reason — an unreachable backend is a server
 * problem, not proof that the device has no network.
 */
export function describeAuthenticationFailure(input: {
  readonly accountSuspended?: boolean | undefined;
  /** The install holds no root signing key, so only its device key signs in. */
  readonly deviceKeyOnly?: boolean | undefined;
  readonly identityMismatch?: boolean | undefined;
  readonly online: boolean;
}): string {
  if (input.accountSuspended) {
    return ACCOUNT_SUSPENDED_MESSAGE;
  }
  if (input.identityMismatch) {
    return IDENTITY_ACKNOWLEDGMENT_MISMATCH_MESSAGE;
  }
  if (!input.online) {
    return "Authentication failed: no network connection.";
  }
  return input.deviceKeyOnly
    ? `Authentication failed. ${DEVICE_KEY_RECOVERY_HINT}`
    : "Authentication failed.";
}

export interface AuthenticateAction {
  /**
   * Run the login, with a second factor once one was asked for; resolves to
   * whether authentication succeeded.
   */
  readonly authenticate: (twoFactor?: SessionTwoFactorCode) => Promise<boolean>;
  readonly authenticating: boolean;
  /**
   * A human reason for the most recent failure, or why this install is signed
   * out: its device was removed. Null when there is none.
   */
  readonly error: string | null;
  /**
   * Forgets a failed attempt. That the device was removed stays: it is so until
   * a sign-in works or the identity changes.
   */
  readonly clearError: () => void;
  /**
   * Set while sign-in waits on a code from the person: the identity has
   * two-factor on and this device sent none, or the last code failed.
   */
  readonly twoFactorPrompt: TwoFactorLoginErrorCode | null;
}

/**
 * Shared "log in with the current identity" action: runs the crypto-session
 * login, tracks a busy flag, and derives a human error on failure — surfacing a
 * lost connection instead of the generic message. Used by both the Identity
 * Manager and the Org Manager authentication gate so the two report the same
 * reason from one place.
 */
export function useAuthenticateAction(): AuthenticateAction {
  const { login, loginWithSecondFactor } = useCryptoSession();
  const { logError } = useLog();
  const tearleads = useTearleads();
  const deviceRemoved = useTearleadsExternalValue(
    tearleads.session.subscribe,
    () => tearleads.session.deviceSignInRemoved,
  );
  const [state, dispatch] = useReducer(
    transitionAuthenticateAction,
    INITIAL_AUTHENTICATE_ACTION_STATE,
  );
  // Each attempt is tagged; only the latest one may finish the state.
  const latest = useRef(0);

  const authenticate = useCallback(
    async (twoFactor?: SessionTwoFactorCode): Promise<boolean> => {
      const tag = ++latest.current;
      dispatch({ type: "started" });
      const finish = (event: Parameters<typeof dispatch>[0]) => {
        if (tag === latest.current) dispatch(event);
      };
      try {
        const authenticated = twoFactor
          ? await loginWithSecondFactor(twoFactor)
          : await login();
        if (authenticated) {
          finish({ type: "succeeded" });
        } else if (tearleads.session.deviceSignInRemoved) {
          finish({ type: "device-removed" });
        } else {
          // Read the network store now, not a render-time snapshot, so a source
          // event that arrived during the authentication attempt is reflected.
          finish({
            message: describeAuthenticationFailure({
              deviceKeyOnly: holdsDeviceKeyOnly(tearleads.identity),
              online: tearleads.network.online,
            }),
            type: "failed",
          });
        }
        return authenticated;
      } catch (caught: unknown) {
        const refusal = twoFactorRefusal(caught);
        if (refusal) {
          finish({
            message: TWO_FACTOR_MESSAGES[refusal],
            prompt: refusal,
            type: "second-factor-refused",
          });
          return false;
        }
        if (caught instanceof SignInDatabaseUnavailableError) {
          logError("Sign-in could not open the local database", caught);
          finish({
            message: SIGN_IN_DATABASE_UNAVAILABLE_MESSAGE,
            type: "failed",
          });
          return false;
        }
        const identityMismatch = isIdentityAcknowledgmentMismatch(caught);
        logError(
          identityMismatch
            ? "Authentication refused by identity acknowledgment"
            : "Authentication failed",
          caught,
        );
        finish({
          message: describeAuthenticationFailure({
            accountSuspended: isAccountSuspended(caught),
            identityMismatch,
            online: tearleads.network.online,
          }),
          type: "failed",
        });
        return false;
      }
    },
    [login, loginWithSecondFactor, logError, tearleads],
  );

  const clearError = useCallback(() => {
    dispatch({ type: "dismissed" });
  }, []);

  const twoFactorPrompt = state.status === "idle" ? null : state.prompt;
  // It belongs to the session and not to an attempt: a removed device's session
  // ends by itself, and the next identity has another one. An earlier failure
  // makes way for it, and it makes way for an attempt and for a code.
  const signedOutReason =
    deviceRemoved && state.status !== "authenticating" && !twoFactorPrompt
      ? DEVICE_REMOVED_MESSAGE
      : null;
  const failure = state.status === "failed" ? state.message : null;

  return {
    authenticate,
    authenticating: state.status === "authenticating",
    clearError,
    error: signedOutReason ?? failure,
    twoFactorPrompt,
  };
}
