import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import {
  DEFAULT_REVOKE_LOGOUT_TIMEOUT_MS,
  logoutRemoteViaEngine,
  trackSubsequentAuthenticatedSignIn,
} from "@tearleads/client-sdk/engine-workflows";
import type { EngineHostContextValue } from "../../../providers/engine/EngineProvider";
import { waitForEngineClientForLogout } from "../../../providers/engine/resolveReadyEngineClientForIdentity";

export const DEVICE_REVOKE_NOT_CONFIRMED_MESSAGE =
  "We couldn't confirm this device was removed from your account's Devices list. Check Devices on another signed-in device and remove it if it is still listed.";

/**
 * Has the session say whether a log out deleted the device keys, so that the
 * page offers to add this install before the emptied database is open again.
 * An install without the root key cannot add itself.
 */
export function sayDeviceKeysDeleted({
  identity,
  session,
}: Pick<Tearleads, "identity" | "session">): (deleted: boolean) => void {
  return (deleted) => {
    if (identity.signingKeyPair === null) return;
    session.setContext({ signInRefusal: deleted ? "device_unknown" : null });
  };
}

function wrapFallbackWithRevokeNotice(
  alwaysWipesLocalData: boolean,
  onDeviceRevokeNotConfirmed: (() => void) | undefined,
  onAfterLocalLogout?: (current: () => boolean) => Promise<void>,
): ((current: () => boolean) => Promise<void>) | undefined {
  if (!alwaysWipesLocalData || !onDeviceRevokeNotConfirmed) {
    return onAfterLocalLogout;
  }
  return async (current) => {
    if (onAfterLocalLogout) {
      await onAfterLocalLogout(current);
    }
    if (current()) {
      onDeviceRevokeNotConfirmed();
    }
  };
}

export function buildLogoutSession(input: {
  readonly alwaysWipesLocalData: boolean;
  readonly apiBaseUrl: string | undefined;
  readonly engineClient: EngineClient | null;
  readonly engineHost: Pick<EngineHostContextValue, "getHostSnapshot"> | null;
  readonly ensureIdentityReady: (signingFingerprint: string) => Promise<void>;
  readonly onDeviceRevokeNotConfirmed?: (() => void) | undefined;
  readonly tearleads: Tearleads;
}) {
  const {
    alwaysWipesLocalData,
    apiBaseUrl,
    engineClient,
    engineHost,
    ensureIdentityReady,
    onDeviceRevokeNotConfirmed,
    tearleads,
  } = input;
  if (!engineClient && !alwaysWipesLocalData) {
    return tearleads.session;
  }
  if (!engineClient && !engineHost) {
    return {
      logoutRemote: (
        onAfterLocalLogout?: (current: () => boolean) => Promise<void>,
      ) =>
        tearleads.session.logoutRemote(
          wrapFallbackWithRevokeNotice(
            alwaysWipesLocalData,
            onDeviceRevokeNotConfirmed,
            onAfterLocalLogout,
          ),
        ),
    };
  }
  return {
    logoutRemote: async (
      onAfterLocalLogout?: (current: () => boolean) => Promise<void>,
    ) => {
      const identitySnapshot = tearleads.identity.snapshot;
      const sameSignIn = tearleads.session.captureSignIn();
      const startedAt = Date.now();
      const subsequentSignIn = trackSubsequentAuthenticatedSignIn(
        tearleads,
        sameSignIn,
      );
      let resolvedClient: EngineClient | null;
      try {
        resolvedClient =
          engineClient ??
          (alwaysWipesLocalData
            ? await waitForEngineClientForLogout({
                engineClient: null,
                engineHost,
                ensureIdentityReady,
                tearleads,
              })
            : null);
      } finally {
        subsequentSignIn.stop();
      }
      if (
        tearleads.identity.snapshot !== identitySnapshot ||
        subsequentSignIn.occurred() ||
        (!sameSignIn() && tearleads.session.isAuthenticated)
      ) {
        return false;
      }
      if (resolvedClient) {
        const remainingTimeoutMs = alwaysWipesLocalData
          ? Math.max(
              1_000,
              DEFAULT_REVOKE_LOGOUT_TIMEOUT_MS - (Date.now() - startedAt),
            )
          : undefined;
        return logoutRemoteViaEngine(
          resolvedClient,
          tearleads,
          onAfterLocalLogout,
          remainingTimeoutMs,
          apiBaseUrl,
          {
            onDeviceRevokeNotConfirmed,
            revokeCurrentDevice: alwaysWipesLocalData,
          },
        );
      }
      return tearleads.session.logoutRemote(
        wrapFallbackWithRevokeNotice(
          alwaysWipesLocalData,
          onDeviceRevokeNotConfirmed,
          onAfterLocalLogout,
        ),
      );
    },
  };
}
