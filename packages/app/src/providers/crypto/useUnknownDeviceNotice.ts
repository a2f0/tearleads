import type { EngineClient } from "@tearleads/client-sdk";
import { useEffect } from "react";
import { useEngineDeviceEnrollment } from "../engine/useEngineDeviceEnrollment";
import { useIdentity } from "../identity/IdentityProvider";
import { useTearleads } from "../sdk/TearleadsProvider";
import { useTearleadsStoreSnapshot } from "../sdk/useTearleadsSubscription";

/**
 * Finds that this install knows its account and has no device keys for it while
 * nobody signs in, so that the page offers to add it at once and not only after a
 * sign-in was refused. An install without the root key cannot add itself.
 */
export function useUnknownDeviceNotice(
  engineClient: EngineClient | null,
  apiBaseUrl: string,
): void {
  const { signingKeyPair } = useIdentity();
  const { session } = useTearleads();
  const { isAuthenticated, signInRefusal, userId } =
    useTearleadsStoreSnapshot(session);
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
  const unknown = enabled && loaded && enrollment === null;
  useEffect(() => {
    if (unknown && signInRefusal === null) {
      session.setContext({ signInRefusal: "device_unknown" });
    }
  }, [session, signInRefusal, unknown]);
}
