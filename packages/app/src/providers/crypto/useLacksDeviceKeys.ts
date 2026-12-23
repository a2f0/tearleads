import type { EngineClient } from "@tearleads/client-sdk";
import { useEngineDeviceEnrollment } from "../engine/useEngineDeviceEnrollment";
import { useIdentity } from "../identity/IdentityProvider";
import { useTearleads } from "../sdk/TearleadsProvider";
import { useTearleadsStoreSnapshot } from "../sdk/useTearleadsSubscription";

/**
 * Whether this install is signed out, knows its account and has no device keys
 * for it, so that the page offers to add it at once and not only after a sign-in
 * was refused. An install without the root key cannot add itself.
 */
export function useLacksDeviceKeys(
  engineClient: EngineClient | null,
  apiBaseUrl: string,
): boolean {
  const { signingKeyPair } = useIdentity();
  const { isAuthenticated, userId } = useTearleadsStoreSnapshot(
    useTearleads().session,
  );
  const enabled =
    !isAuthenticated &&
    engineClient !== null &&
    signingKeyPair !== null &&
    userId !== null;
  const { enrollment, loaded } = useEngineDeviceEnrollment({
    apiBaseUrl,
    enabled,
    engineClient,
    userId,
  });
  return enabled && loaded && enrollment === null;
}
