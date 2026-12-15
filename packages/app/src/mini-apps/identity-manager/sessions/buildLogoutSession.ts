import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import type { EngineHostContextValue } from "../../../providers/engine/EngineProvider";
import {
  DEFAULT_REVOKE_LOGOUT_TIMEOUT_MS,
  logoutRemoteViaEngine,
} from "../../../providers/engine/engineAuthActions";
import {
  trackSubsequentAuthenticatedSignIn,
  waitForEngineClientForLogout,
} from "../../../providers/engine/engineDeviceIdentityHelpers";

export const DEVICE_REVOKE_NOT_CONFIRMED_MESSAGE =
  "Logged out, but this device could not be removed from your account's Devices list. Remove it from another signed-in device.";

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
  if (!engineClient && (!alwaysWipesLocalData || !engineHost)) {
    return tearleads.session;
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
      return tearleads.session.logoutRemote(onAfterLocalLogout);
    },
  };
}
