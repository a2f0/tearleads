import type { EngineClient } from "@tearleads/client-sdk";
import { readEngineBoundUserId } from "@tearleads/client-sdk/engine-workflows";
import { useEffect, useState } from "react";
import { useEngineDeviceEnrollment } from "../engine/useEngineDeviceEnrollment";
import { useIdentity } from "../identity/IdentityProvider";
import { useTearleads } from "../sdk/TearleadsProvider";
import { useTearleadsStoreSnapshot } from "../sdk/useTearleadsSubscription";

/**
 * The account that the database of `engineClient` names for this identity, or
 * null without one. A sign-in asks the same and says what it finds, so a read
 * that fails is not repeated.
 */
function useBoundUserId(
  engineClient: EngineClient | null,
  apiBaseUrl: string,
  signingFingerprint: string | null,
): string | null {
  const [boundUserId, setBoundUserId] = useState<string | null>(null);
  useEffect(() => {
    if (!engineClient || !signingFingerprint) return undefined;
    let current = true;
    void readEngineBoundUserId(
      engineClient,
      apiBaseUrl,
      signingFingerprint,
    ).then(
      (userId) => {
        if (current) setBoundUserId(userId);
      },
      () => undefined,
    );
    return () => {
      current = false;
      setBoundUserId(null);
    };
  }, [apiBaseUrl, engineClient, signingFingerprint]);
  return boundUserId;
}

/**
 * Whether this install is signed out, knows its account, from its session or its
 * database, and has no device keys for it, so that the page offers to add it at
 * once and not only after a sign-in was refused. An install without the root key
 * cannot add itself.
 */
export function useLacksDeviceKeys(
  engineClient: EngineClient | null,
  apiBaseUrl: string,
): boolean {
  const { signingFingerprint, signingKeyPair } = useIdentity();
  const session = useTearleadsStoreSnapshot(useTearleads().session);
  const canAddItself = !session.isAuthenticated && signingKeyPair !== null;
  const boundUserId = useBoundUserId(
    canAddItself ? engineClient : null,
    apiBaseUrl,
    signingFingerprint,
  );
  const userId = session.userId ?? boundUserId;
  const enabled = canAddItself && engineClient !== null && userId !== null;
  const { enrollment, loaded } = useEngineDeviceEnrollment({
    apiBaseUrl,
    enabled,
    engineClient,
    userId,
  });
  return enabled && loaded && enrollment === null;
}
