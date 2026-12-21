import type { EngineClient } from "@tearleads/client-sdk";
import { bindEngineDeferredEnrollmentRetry } from "@tearleads/client-sdk/engine-workflows";
import { useEffect } from "react";
import { useTearleads } from "../sdk/TearleadsProvider";

/** Retries a transiently failed root-key device enrollment in the same session. */
export function useEngineDeferredEnrollmentRetry(
  activeEngineClient: EngineClient | null,
  apiBaseUrl: string,
): void {
  const tearleads = useTearleads();
  useEffect(
    () =>
      activeEngineClient
        ? bindEngineDeferredEnrollmentRetry(activeEngineClient, tearleads, {
            apiBaseUrl,
          })
        : undefined,
    [activeEngineClient, apiBaseUrl, tearleads],
  );
}
