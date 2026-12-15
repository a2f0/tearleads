import type { SessionTwoFactorCode } from "@tearleads/client-sdk";
import { loginViaEngine } from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useMemo } from "react";
import type { EngineHostContextValue } from "../engine/EngineProvider";
import { resolveReadyEngineClientForIdentity } from "../engine/resolveReadyEngineClientForIdentity";
import type { useTearleads } from "../sdk/TearleadsProvider";

/**
 * A sign-in could not start because this device's local database would not
 * open. The database holds the device key a sign-in uses.
 */
export class SignInDatabaseUnavailableError extends Error {
  constructor(cause: unknown) {
    super("The local database is not available for sign-in", { cause });
    this.name = "SignInDatabaseUnavailableError";
  }
}

/**
 * The SDK refuses a sign-in while the local database is not ready: the
 * install's device key is stored there, and it never signs in with a root key
 * instead. So a login waits for a database that is still opening, as one is
 * after a log out that emptied it, and asks again for one that gave up,
 * rather than fail without sending a request.
 *
 * Resolves false when the login is no longer wanted: the wait comes before
 * the SDK knows of the attempt, so an identity change, a sign-in, or a
 * sign-out meanwhile ends it here. Throws when the database will not open.
 */
async function signInDatabaseReady(
  tearleads: ReturnType<typeof useTearleads>,
  ensureIdentityDatabaseReady: (signingFingerprint: string) => Promise<void>,
): Promise<boolean> {
  const signingFingerprint = tearleads.identity.signingFingerprint;
  if (!signingFingerprint) return true;
  const sameSignIn = tearleads.session.captureSignIn();
  const superseded = () =>
    !sameSignIn() ||
    tearleads.identity.signingFingerprint !== signingFingerprint;
  try {
    await ensureIdentityDatabaseReady(signingFingerprint);
  } catch (error) {
    // Another identity's database took this one's place.
    if (superseded()) return false;
    throw new SignInDatabaseUnavailableError(error);
  }
  return !superseded();
}

export function useCryptoAuthActions(
  tearleads: ReturnType<typeof useTearleads>,
  ensureIdentityDatabaseReady: (signingFingerprint: string) => Promise<void>,
  engineHost: EngineHostContextValue | null,
  apiBaseUrl: string,
  acquireAuthHold?: () => () => void,
) {
  const logout = useCallback(() => {
    tearleads.session.logout();
  }, [tearleads]);

  const authenticate = useCallback(
    async (
      challengeHex?: string,
      twoFactor?: SessionTwoFactorCode,
    ): Promise<boolean> => {
      if (
        !tearleads.identity.signingKeyPair &&
        !tearleads.identity.rootIdentity
      ) {
        return false;
      }

      const releaseHold = acquireAuthHold?.();
      try {
        if (
          !(await signInDatabaseReady(tearleads, ensureIdentityDatabaseReady))
        ) {
          return false;
        }
        const activeEngineClient = resolveReadyEngineClientForIdentity(
          engineHost?.getHostSnapshot(),
          tearleads.identity.signingFingerprint,
        );
        if (activeEngineClient) {
          return await loginViaEngine(
            activeEngineClient,
            tearleads,
            apiBaseUrl,
            {
              challengeHex,
              twoFactor,
            },
          );
        }
        return await tearleads.session.login(challengeHex, twoFactor);
      } finally {
        releaseHold?.();
      }
    },
    [
      acquireAuthHold,
      apiBaseUrl,
      engineHost,
      ensureIdentityDatabaseReady,
      tearleads,
    ],
  );
  const login = useCallback(() => authenticate(), [authenticate]);
  const loginWithSecondFactor = useCallback(
    (twoFactor: SessionTwoFactorCode) => authenticate(undefined, twoFactor),
    [authenticate],
  );

  return useMemo(
    () => ({
      login,
      loginWithChallenge: authenticate,
      loginWithSecondFactor,
      logout,
    }),
    [authenticate, login, loginWithSecondFactor, logout],
  );
}
