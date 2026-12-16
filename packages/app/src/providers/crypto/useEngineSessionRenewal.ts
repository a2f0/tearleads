import type { EngineClient } from "@tearleads/client-sdk";
import {
  bindEngineSessionRenewal,
  renewSessionViaEngine,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useEffect } from "react";
import { useOptionalEngineHost } from "../engine/EngineProvider";
import { resolveReadyEngineClientForIdentity } from "../engine/resolveReadyEngineClientForIdentity";
import {
  useRegisterSessionExpiredRenewer,
  useTearleads,
} from "../sdk/TearleadsProvider";

/**
 * Follows the sessions the engine renews on its own, and signs in through the
 * engine when it or the API client needs the host to.
 */
export function useEngineSessionRenewal(
  activeEngineClient: EngineClient | null,
  apiBaseUrl: string,
): void {
  const tearleads = useTearleads();
  const engineHost = useOptionalEngineHost();
  const renewer = useCallback(async () => {
    const liveClient = resolveReadyEngineClientForIdentity(
      engineHost?.getHostSnapshot(),
      tearleads.identity.signingFingerprint,
    );
    if (!liveClient) {
      return null;
    }
    return renewSessionViaEngine(liveClient, tearleads, apiBaseUrl);
  }, [apiBaseUrl, engineHost, tearleads]);
  useRegisterSessionExpiredRenewer(activeEngineClient ? renewer : null);
  useEffect(
    () =>
      activeEngineClient
        ? bindEngineSessionRenewal(activeEngineClient, tearleads)
        : undefined,
    [activeEngineClient, tearleads],
  );
}
